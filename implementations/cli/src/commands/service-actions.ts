import { spawn } from "node:child_process";
import { codeSpan, serviceWebSessionPath, readLocalRecordSource, WEB_SERVICE_ADAPTER, webBoundUrl } from "@cotal-ai/workspace";
import * as prompts from "../lib/prompts.js";
import { accessSync, constants, lstatSync, readlinkSync, statSync } from "node:fs";
import type { ParsedArgs } from "@cotal-ai/core";
import { ConfirmationRequired, CommandFailure, canonicalRoot, commandFailureReport, homeCotalDir, isCommandFailure, oneLine, presentationOf, processGroupMembers, processGroupOf, protectedLocalDirectory, renderReport, writeResult, type Report, type ServiceAdapterKernelStopPlan, type ServiceAdapterStopPlan } from "@cotal-ai/workspace";
import { reportOnInterrupt } from "../lib/interrupt-report.js";
import { observeRecordedSupervisor, systemdServiceExit, systemdUserUnitDirectory } from "../lib/service-systemd.js";
import { observeSystemdAttempt } from "../lib/service-systemd-attempt-read.js";
import { inspectSystemdInstall } from "../lib/service-systemd-plan.js";
import { assertSystemdUnitSources } from "../lib/service-systemd-unit.js";
import { inspectLaunchdInstall } from "../lib/service-launchd-plan.js";
import { installSystemdService } from "../lib/service-systemd-install.js";
import { uninstallSystemdService } from "../lib/service-systemd-uninstall.js";
import { controlSystemdService } from "../lib/service-systemd-control.js";
import { recoverableReseed } from "../lib/service-systemd-reseed.js";
import { reserveStoppedServiceInstance } from "../lib/service-stopped-allocation.js";
import { displayCmd, selfArgv } from "../lib/self-exec.js";
import { shellWord } from "../lib/endpoint-errors.js";
import { seedWriterKind } from "../seed/paths.js";
import { serviceInstallIntentFor, serviceInstallIntentProjection, serviceInstallIntents } from "../lib/service-install-intent.js";
import { serviceUninstallIntentFor, serviceUninstallIntentProjection, serviceUninstallIntents } from "../lib/service-uninstall-intent.js";
import { serviceUnitActionFor, serviceUnitActionStore } from "../lib/service-unit-action.js";
import { followServiceJournal, readServiceJournal } from "../lib/service-journal.js";
import { abandonServiceStop } from "./service-abandon-stop.js";
import { followServiceLog } from "./service-log-follow.js";
import { canPrompt } from "./meshes-wizard.js";
import { serviceConfirmCommand, yesRequired } from "../lib/confirmation-required.js";
import { fullStoreStopRefusal, jetStreamDisabled, jetStreamDisabledRefusal, preparationTimeout, recordedStore, storeRefusedWrite } from "../lib/broker-store-health.js";
import { brokerStopBlocked } from "../lib/broker-service.js";
import { controlsRecordedAdapter, resolveServiceAdapter } from "../lib/service-adapters.js";
import { assertDefinitionRoot, serviceDefinitionStore, type ServiceDefinitionSnapshot } from "../lib/service-definitions.js";
import { addedDefinitionStep, stackMemberFor, STACK_ADAPTER } from "../lib/stack-journal.js";
import { assertManagerStartOptions, checkManagerStartRoster } from "../lib/service-presets.js";
import { adapterInstallRefusal, serviceListStep, stopPreviewStep, type PresetServiceTarget } from "../lib/service-preset-target.js";
import { definitionListeners, exposedPlaintext, listenerRow } from "../lib/stack-listeners.js";
import { instanceProjection, observeServiceProcess, serviceInstances, serviceInstanceStore, type ServiceInstanceSnapshot } from "../lib/service-instances.js";
import { assertNoServiceUnitAttempts, assertRestartAdmitted, PROCESS_STOP_GRACE_MS, prepareKernelServiceStop, prepareNativeServiceStop, prepareProcessService, processServiceIdleExitRefusal, readinessAddressSurvivors, readServiceLog, retainedStopRequest, selectServiceInstance, settlePublishedStop, startProcessService, stopProcessService } from "../lib/service-process.js";
import { recordTelemetryError } from "../telemetry.js";

function foregroundServiceSignalExit(signal: "SIGINT" | "SIGTERM"): number {
  recordTelemetryError(`foreground service received ${signal}`);
  return signal === "SIGINT" ? 130 : 143;
}

/** The file a running instance's process executes, as the kernel reports it, or null when the
 *  process is not running here or this platform has no `/proc`. */
function runningExecutable(row: ReturnType<typeof instanceProjection>): string | null {
  if (row.observedProcess !== "running" || row.pid === null) return null;
  try {
    return readlinkSync(`/proc/${row.pid}/exe`);
  } catch {
    return null;
  }
}

function instanceView(row: ReturnType<typeof instanceProjection> & { executable?: string | null }, title: string): Report {
  return { sections: [{ title, blocks: [{ kind: "fields", rows: [["Definition", row.definition], ["Space", row.space], ["Instance", row.instanceId], ["Execution host", row.executionHost], ["Recorded state", row.startInterrupted ? "start interrupted: the command that started it ended before readiness was established" : row.recordedState],["Process observation", row.observedProcess], ...(row.idleExited ? [["Stopped", `by itself at ${row.idleExited.observedAt}, after ${row.idleExited.idleSeconds} s with no agents`]] as const : row.managerIdleExit !== null && row.observedProcess === "running" ? [["Idle exit", `after ${row.managerIdleExit} s with no agents or pending work; \`cotal status --components\` shows pending work`]] as const : []), ["PID", row.pid === null ? "not established" : String(row.pid)], ...(row.executable !== undefined ? [["Executable", row.executable ?? (row.observedProcess === "running" ? "not readable on this host" : "no running process")]] as const : []), ["Readiness observation", row.readinessObservation], ["Readiness as of", row.readinessAsOf], ["Stop policy", row.stopPolicy], ["Serving endpoint", !row.nativeEndpoint ? "not checked" : row.nativeEvidence === "local-process-receipt" ? "child-reported local receipt; not an attributed endpoint response" : "adapter-checked observation; not a fresh status query"], ["Adapter", row.adapter ? `${row.adapter.name} · ${row.adapter.package ?? "composition root"}@${row.adapter.version}` : "generic process"], ...(row.nativeEndpoint ? [["Endpoint class", row.nativeEndpoint.endpoint], ["Native instance", row.nativeEndpoint.instanceId], ["Native principal", `${row.nativeEndpoint.owner}.${row.nativeEndpoint.actor}`], ["Native lifecycle", row.nativeEndpoint.lifecycleUid], ["Native epoch", String(row.nativeEndpoint.epoch)], ["Adapter observed at", row.adapterObservedAt ?? "not recorded"]] as const : []), ...(row.nativeStop ? [["Native stop", "returned for the original request"], ["Native stop request", row.nativeStop.requestId], ["Native cleanup", row.nativeStop.cleanup]] as const : []), ...(row.stopPolicy === "process" ? row.processStop ? [["Process stop evidence", "recorded signal and original process exit"], ["Recorded stop signal", row.processStop.signal], ["Recorded stop request", row.processStop.requestId], ["Exit observed at", row.processStop.observedAt]] as const : [["Process stop evidence", "not recorded"]] as const : []), ...(row.reportedListener ? [["Reported listener", row.reportedListener.nats.join(", ")], ["Listener evidence", "the pinned child's own launch-bound ports file; not JetStream, trust or endpoint readiness"]] as const : []), ...(row.kernelStop ? [["Broker stop", "exact process exit observed"], ["Broker stop request", row.kernelStop.requestId], ["Broker shutdown trace", row.kernelStop.brokerShutdownTrace], ["Broker cleanup", row.kernelStop.cleanup]] as const : []), ["Recorded supervisor", row.supervisor], ["Supervisor discovery", row.supervisorObservation], ["Recorded unit", row.supervisorRecord.unit ?? "none recorded"], ["Unit file", row.supervisorRecord.fileObservation], ["OS unit state", row.supervisorRecord.osState], ["Autostart", row.supervisorRecord.autostart], ...(row.supervisorRecord.seededGeneration ? [["Private store generation", row.supervisorRecord.seededGeneration]] as const : []), ["Request", row.requestId], ["Original launch", row.launchRequestId]] }, { kind: "lines", lines: ["A process proof is not a serving endpoint. HTTP readiness proves reachability, not listener ownership. An adapter observation names only its checked native lifecycle as of the recorded time. Only the creation-pinned direct process is controlled; this is not a process sandbox or a claim that arbitrary descendants are gone. No recorded supervisor means none assigned by this controller, not a verified absence of external OS supervision. Matching recorded unit bytes prove neither active supervision nor enabled autostart; missing or modified files do not authorize direct-process fallback."] }] }] };
}

export function nativeImpactView(plan: ServiceAdapterStopPlan): Report {
  return { sections: [{ title: "Native service stop impact", blocks: [
    { kind: "fields", rows: [["Scope", plan.evidence === "local-process-receipt" ? "the pinned child's own local receipt; not an attributed endpoint response and not reserved" : "complete native impact observation; not reserved"], ["Native instance", plan.native.instanceId], ["Lifecycle", plan.native.lifecycleUid], ["Epoch", String(plan.native.epoch)], ["Observed at", plan.observedAt], ["Agent policy", plan.withAgents ? "request all native agent stops" : "native runtime default"], ["Scope fingerprint", plan.scopeSha256]] },
    plan.subjects.length ? { kind: "table", columns: [{ key: "name", label: "Agent" }, { key: "id", label: "Full identity" }, { key: "uid", label: "Lifecycle" }, { key: "action", label: "Requested seat action" }], rows: plan.subjects.map((row) => ({ name: row.name, id: row.id, uid: row.lifecycleUid, action: { text: row.action, tone: row.action === "release-custody" ? "waiting" : "failed" } })) } : { kind: "lines", lines: ["No managed agent rows in this complete observation."] },
    { kind: "lines", lines: ["The child rechecks this scope and native incarnation before stopping. Changed scope refuses without a broader policy. A returned native stop and original process exit do not establish authority, lease or descendant cleanup."] },
  ] }] };
}

export function kernelImpactView(plan: ServiceAdapterKernelStopPlan): Report {
  return { sections: [{ title: "Broker stop scope", blocks: [
    { kind: "fields", rows: [["Scope", "exact pinned broker process; not reserved"], ["Space", plan.binding.space], ["Root", plan.binding.root], ["Broker", plan.binding.server], ["Configuration digest", plan.binding.configSha256], ["Observed at", plan.observedAt], ["Scope fingerprint", plan.scopeSha256]] },
    { kind: "lines", lines: ["Stopping the broker disconnects every client of this space. The stop rechecks this scope and the exact process before one SIGTERM, then waits for that process to exit. An observed exit is not a broker acknowledgement or store, registry or credential cleanup. A process that does not exit is retained as unknown, with no force kill or restart."] },
  ] }] };
}

/** What a generic stop would signal, as its preview names it. */
function stopSignalText(signal: { scope: "process-group" | "process"; pid: number; processes: number; graceMs: number }): string {
  const grace = `${signal.graceMs / 1000}s`;
  return signal.scope === "process-group"
    ? `SIGTERM to process group ${signal.pid} (${signal.processes} ${signal.processes === 1 ? "process" : "processes"}), then SIGKILL to any still in it after ${grace}`
    : `SIGTERM to PID ${signal.pid} alone, then SIGKILL after ${grace} if it still runs`;
}

/** The install's own unit-path inspection fails for every instance ID when `directory` exists but cannot hold or show a
 *  child: it is not a folder, or this user cannot search it. Checked through the same path resolution before an instance
 *  is allocated, so the install's inspection refusal arrives without one. A missing folder is created later. */
function assertUnitDirectoryInspectable(directory: string, target: object): void {
  try {
    if (!statSync(directory).isDirectory()) throw Object.assign(new Error("not a folder"), { code: "ENOTDIR" });
    accessSync(directory, constants.X_OK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "the proposed unit path could not be inspected; no absent unit was inferred", { target });
  }
}

function previewNativeInstall(definition: ServiceDefinitionSnapshot, selected: ServiceInstanceSnapshot | undefined, presentation: ReturnType<typeof presentationOf>, commandName: string): void {
  if (!selected) {
    if (process.platform !== "linux" && process.platform !== "darwin") throw new CommandFailure("refused", "UNSUPPORTED", "native user-unit installation inspection requires Linux or macOS; no instance was allocated");
    if (definition.record.value.launch.type !== "process" || Object.keys(definition.record.value.envRefs ?? {}).length || definition.record.value.credentialRef) throw new CommandFailure("refused", "UNSUPPORTED", "native unit allocation requires a direct process without host environment or credential references");
    prepareProcessService(definition);
    if (process.platform === "linux") systemdUserUnitDirectory();
    let cli: string[];
    try { cli = selfArgv(); }
    catch { throw new CommandFailure("refused", "UNSUPPORTED", "the native unit inspection needs a durable installed Cotal executable before any instance can be allocated"); }
    if (cli.length !== 2) throw new CommandFailure("refused", "UNSUPPORTED", "the native unit cannot be installed from a transient loader or extra Node launch flags");
    const target = { space: definition.record.value.space, name: definition.name, instanceId: null };
    writeResult(presentation, { command: commandName, target, result: { kind: "service-install-inspection", dryRun: true, ...target, wouldAllocateStoppedInstance: true, unit: null, unitPath: null, privateSeed: "not-created", autostart: "not-enabled", serviceStarted: false }, completeness: "partial", partial: { message: "No instance exists. Apply would need to allocate one stopped full ID before rendering a unit; no ID, source digest or ownership was inferred by this preview." } }, (): Report => ({ sections: [{ title: "Proposed native service allocation", blocks: [{ kind: "fields", rows: [["Space", target.space], ["Definition", target.name], ["Instance", "not allocated"], ["Unit", "not rendered"], ["Start", "not attempted"]] }, { kind: "lines", lines: ["Install would reserve a stopped full instance ID first. This inspection created no instance, unit, private state or native autostart link; preview is not installation authority."] }] }] }));
    return;
  }
  if (process.platform === "darwin") {
    const planned = inspectLaunchdInstall(definition, selected);
    const { target, unit, unitPath, privateHome, directoryState, existing } = planned;
    const result = { kind: "service-install-inspection" as const, dryRun: true, ...target, unit: unit.unit, unitPath, unitSha256: unit.sha256, privateHome, directoryState, existing,
      unitSource: "rendered-not-written", privateSeed: "not-created", receipt: "not-created", autostart: "not-enabled", serviceStarted: false };
    writeResult(presentation, { command: commandName, target, result, completeness: "partial", partial: { message: "The read-only LaunchAgent candidate does not establish a user domain, parent ownership, native registration, private seed or receipt. macOS install apply remains unavailable." } }, (data): Report => ({ sections: [{ title: "Proposed native LaunchAgent", blocks: [
      { kind: "fields", rows: [["Space", data.space], ["Definition", data.name], ["Instance", data.instanceId], ["Label", data.unit], ["Plist", data.unitPath], ["LaunchAgents directory", data.directoryState], ["Existing file", data.existing], ["Source digest", data.unitSha256], ["Private state candidate", data.privateHome], ["Install", "not attempted"], ["Autostart", "not enabled"]] },
      { kind: "lines", lines: ["The plist was rendered but not written. No user domain or existing job was queried, and no job was loaded or started. A matching path alone would not prove ownership."] },
    ] }] }));
    return;
  }
  if (process.platform !== "linux") throw new CommandFailure("refused", "UNSUPPORTED", "this platform has no native service installation preview; no supervisor was substituted");
  const planned = inspectSystemdInstall(definition, selected);
  const { target, unit, unitPath, privateHome, environmentFile, environment, existing } = planned;
  const { space, name } = target;
  const result = { kind: "service-install-inspection" as const, dryRun: true, ...target, unit: unit.unit, unitPath, unitSha256: unit.sha256, privateHome, environmentFile, environmentSha256: environment.sha256, existing,
    managerEnvironment: "read-only", unitSource: "rendered-not-written", privateSeed: "not-created", receipt: "not-created", daemonReload: "not-requested", autostart: "not-enabled", serviceStarted: false };
  writeResult(presentation, { command: commandName, target, result, completeness: "partial", partial: { message: "This read-only unit candidate is not an installation plan: parent ownership, existing unit provenance, private seed, receipt intent and native enable state are not established." } }, (data): Report => ({ sections: [{ title: "Proposed native service unit", blocks: [
    { kind: "fields", rows: [["Space", space], ["Definition", name], ["Instance", data.instanceId ?? "not established"], ["Unit", data.unit], ["Unit file", data.unitPath], ["Existing file", data.existing], ["Source digest", data.unitSha256], ["Private state candidate", data.privateHome], ["Environment file candidate", data.environmentFile], ["Environment digest", data.environmentSha256], ["Install", "not attempted"], ["Autostart", "not enabled"]] },
    { kind: "lines", lines: ["The user manager supplied its config directory, but the unit's parents, existing file, private seed and supervisor receipt are not installation authority. No file was written, unit enabled or process started. Bare install still refuses."] },
  ] }] }));
}

function previewSystemdUninstall(definition: ServiceDefinitionSnapshot, selected: ServiceInstanceSnapshot, presentation: ReturnType<typeof presentationOf>, commandName: string): void {
  const { space } = definition.record.value, target = { space, name: definition.name, instanceId: selected.name };
  const pending = serviceInstallIntentFor(space, selected.name), removal = serviceUninstallIntentFor(space, selected.name);
  if (pending || removal) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "an installation or removal attempt is retained; its unit, private store or native enable effect may be incomplete", { target: { ...target, attemptId: (pending ?? removal)!.record.value.attemptId, step: (pending ?? removal)!.record.value.step, position: (pending ?? removal)!.record.value.position } });
  const action = serviceUnitActionFor(space, selected.name);
  if (action) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "an earlier native unit action has not settled; its process and user-manager effects were not treated as stopped", { target: { ...target, attemptId: action.record.value.attemptId, operation: action.record.value.operation, position: action.record.value.position } });
  const row = instanceProjection(selected), recorded = row.supervisorRecord;
  if (recorded.mechanism === "none-recorded") throw new CommandFailure("refused", "TARGET_NOT_FOUND", "this exact instance has no owned supervisor receipt; no native unit was inferred from its name", { target });
  if (recorded.mechanism !== "systemd-user") throw new CommandFailure("refused", "UNSUPPORTED", "this source has no native removal inspection for the recorded supervisor mechanism", { target: { ...target, mechanism: recorded.mechanism } });
  if (recorded.fileObservation !== "matches-recorded-bytes") throw new CommandFailure("refused", "CONFLICT", "the recorded unit is missing, modified, unreadable or belongs to another host; it was not considered removable", { target: { ...target, unit: recorded.unit, fileObservation: recorded.fileObservation } });
  const native = observeRecordedSupervisor(selected.record.value, recorded);
  let privateStore: "owned-private" | "missing" | "unavailable-or-unattributed" = "unavailable-or-unattributed";
  try {
    const stat = lstatSync(recorded.privateHome!);
    protectedLocalDirectory(recorded.privateHome!);
    if (process.getuid !== undefined && stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0) privateStore = "owned-private";
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") privateStore = "missing"; }
  const result = { kind: "service-uninstall-inspection" as const, dryRun: true, ...target, unit: recorded.unit, unitPath: recorded.unitPath, fileObservation: recorded.fileObservation,
    native, privateStore, process: row.observedProcess, storedDefinition: true, receiptRetained: true, unitDisabled: false, unitRemoved: false, serviceStopped: false, autostart: "not-proven" as const };
  writeResult(presentation, { command: commandName, target, result, completeness: "partial", partial: { message: "The unchanged owned unit and one native status snapshot do not reserve a stopped unit or authorize a disable/remove. Bare uninstall is not integrated." } }, (data): Report => ({ sections: [{ title: "Owned unit removal inspection", blocks: [
    { kind: "fields", rows: [["Space", space], ["Definition", definition.name], ["Instance", selected.name], ["Unit", data.unit ?? "not recorded"], ["Recorded file", data.unitPath ?? "not recorded"], ["File", data.fileObservation], ["Private store", data.privateStore], ["User manager", data.native.state], ["Active state", data.native.activeState ?? "not established"], ["Unit file state", data.native.unitFileState ?? "not established"], ["Process", data.process], ["Receipt", "retained"], ["Removal", "not attempted"]] },
    { kind: "lines", lines: ["Only the recorded unit and its private-store directory were inspected. An owned directory is not proof that every child is unchanged. This moment's systemd status does not reserve a stopped unit or safe removal. No unit, instance or definition was changed."] },
  ] }] }));
}

/** What a background start interrupted by SIGINT or SIGTERM left. The signal reaches this process
 *  and not the detached service, which keeps running with its start unsettled. */
function interruptedStart(name: string, space: string, selected: string | undefined): CommandFailure {
  let left: ServiceInstanceSnapshot | undefined;
  try {
    const rows = serviceInstances(space, name);
    left = rows.find((row) => row.record.value.launcher.pid === process.pid) ?? rows.find((row) => row.name === selected);
  } catch { left = undefined; }
  const target = { space, name, instanceId: left?.name ?? null };
  const observed = left && observeServiceProcess(left.record.value);
  return !left
    ? new CommandFailure("failed", "OPERATION_FAILED", `the start of ${name} was interrupted before it launched a process, so nothing was started`, { target, remedy: `run \`cotal service start ${name} --space ${space}\` again` })
    : observed === "running"
      ? new CommandFailure("unknown", "OPERATION_UNKNOWN", `the start of ${name} was interrupted while it waited for readiness; instance ${left.name} (pid ${left.record.value.process?.pid}) was left running, and this start did not establish its readiness`, { target, remedy: `run \`cotal service start ${name} --space ${space}\` to wait for its readiness again, or stop it with \`cotal service stop ${name} --instance ${left.name} --space ${space} --yes\`` })
      : new CommandFailure("unknown", "OPERATION_UNKNOWN", `the start of ${name} was interrupted before it confirmed the process of instance ${left.name} (observed: ${observed}); its record is kept`, { target, remedy: `inspect it with \`cotal service status ${name} --instance ${left.name} --space ${space}\`` });
}

/** The next step for a name that resolves to no saved definition and to no member of the space's
 *  controller stack. */
export function unsavedServiceStep(name: string, mode: string, space: string): string {
  return name === "web" ? "the web dashboard is an extension: add it with `cotal ext add @cotal-ai/web`, then start it with `cotal service start web`" : mode === "stop" ? `list this space's saved definitions with \`cotal service --space ${shellWord(space)}\`` : "add a supported service definition explicitly before starting it";
}

function missingServiceDefinition(space: string, name: string, mode: string, commandName: string, values: ParsedArgs["values"]): CommandFailure {
  const stackName = stackMemberFor(space, name);
  const reading = mode === "logs" || mode === "status";
  const effect = reading ? "nothing was read" : `no process or extension was ${mode === "stop" ? "stopped" : "started"}`;
  const verb = commandName === "down" ? "down" : `${commandName} ${mode}`;
  const remedy = mode === "stop" && values["dry-run"]
    ? stopPreviewStep(space, values, stackName ? { name: stackName, verb } : undefined)
    : values["dry-run"] || (reading && !stackName) ? serviceListStep(values, space)
    : stackName ? `this space's controller stack names it ${stackName}: use \`cotal ${verb} ${stackName} --space ${space}\`${mode === "stop" ? ", or bare `cotal down` to stop the whole stack" : ""}`
    : unsavedServiceStep(name, mode, space);
  return new CommandFailure("refused", "TARGET_NOT_FOUND", `no saved service definition resolves this name in the selected space; ${effect}`, { target: { space, name }, remedy });
}

async function handoffDashboardBrowser(space: string, name: string, instance: ServiceInstanceSnapshot, foreground: boolean, noOpen: boolean) {
  const browserWarnings: { code: string; message: string; target: { space: string; name: string } }[] = [];
  const serviceTarget = `${shellWord(name)} --space ${shellWord(space)}`;
  const sessionSource = foreground ? "the original foreground terminal" : codeSpan(`cotal service logs ${serviceTarget}`);
  const noBrowser = (message = `No browser was opened. Find the private session record in ${sessionSource} and open its single-use link locally.`) => browserWarnings.push({ code: "BROWSER_NOT_OPENED", target: { space, name }, message });
  let refreshedSessionPath: string | undefined;
  const value = instance.record.value;
  try {
    const path = serviceWebSessionPath({ space, instanceId: value.instanceId, launchRequestId: value.launchRequestId, stateDirectory: serviceInstanceStore(space).directory()! });
    const bytes = readLocalRecordSource(path, 16384, true);
    const session = JSON.parse(bytes!.toString("utf8"));
    if (session.instanceId !== value.instanceId || session.launchRequestId !== value.launchRequestId || session.process?.pid !== value.process?.pid || session.process?.token !== value.process?.token || typeof session.launchNonce !== "string") throw new Error("session mismatch");
    if (observeServiceProcess(value) !== "running") throw new Error("browser launch requires a live listener");
    if (["127.0.0.1", "::1"].includes(session.host)) {
      const response = await fetch(new URL("/api/browser-launch", webBoundUrl(session.host, session.port)), { method: "POST", headers: { "x-cotal-browser-launch": session.launchNonce }, redirect: "manual", signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error("browser handoff refused");
      const { launchUrl } = await response.json() as { launchUrl: string };
      const url = new URL(launchUrl);
      if (url.origin !== new URL(session.launchUrl).origin || url.protocol !== "http:" || url.username || url.password || url.pathname !== "/" || !url.searchParams.get("k")) throw new Error("invalid launch URL");
      refreshedSessionPath = path;
      if (!noOpen) {
        if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) noBrowser();
        else {
          const executable = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
          const child = spawn(executable, process.platform === "win32" ? ["/c", "start", "", launchUrl] : [launchUrl], { stdio: "ignore", detached: true, windowsHide: true });
          await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
          child.unref();
        }
      }
    } else if (!noOpen) {
      throw new Error("browser launch requires a local listener");
    }
  } catch (error) {
    const missingOpener = (error as NodeJS.ErrnoException).code === "ENOENT" && (error as NodeJS.ErrnoException).syscall?.startsWith("spawn ");
    const retry = codeSpan(`cotal service start ${serviceTarget}`);
    if (!missingOpener && name === "web") throw new CommandFailure("partial", "OPERATION_PARTIAL", refreshedSessionPath ? "the dashboard is running, but its browser session could not be opened" : "the dashboard is running, but a fresh browser link was not confirmed", { target: { space, name, instanceId: value.instanceId }, remedy: refreshedSessionPath ? `find the private session record in ${sessionSource}, or retry ${retry}` : `inspect ${sessionSource} before retrying ${retry}` });
    // The custom-name start succeeds once its dashboard is running, even if the browser handoff fails.
    noBrowser(missingOpener || refreshedSessionPath ? undefined : `A fresh browser link was not confirmed. Check ${sessionSource} before retrying ${retry}.`);
  }
  return { refreshedSessionPath, browserWarnings };
}

/** `root` is the selected space's root, where a definition must have been added to launch. */
export async function serviceAction(args: ParsedArgs, space: string, root: string, commandName = "service", resolved?: PresetServiceTarget): Promise<void> {
  const [mode, name] = args.positionals as [string, string];
  const values = args.values as { instance?: string; "new-instance"?: boolean; foreground?: boolean; "idle-exit"?: string; "with-agents"?: boolean; "dry-run"?: boolean; yes?: boolean; tail?: string; follow?: boolean; json?: boolean };
  const presentation = presentationOf(args.values);
  const store = serviceDefinitionStore(space, addedDefinitionStep), definition = store.read(name);
  if (!definition) throw missingServiceDefinition(space, name, mode, commandName, args.values);
  if (mode === "start" || mode === "restart" || mode === "install") assertDefinitionRoot(definition, space, root, mode);
  const rows = serviceInstances(space, name);
  let id = values.instance;
  if (mode === "restart" && id === undefined && rows.length === 0) {
    const cli = presentation === "json" ? "cotal" : displayCmd();
    const output = presentation === "json" ? " --json" : presentation === "plain" ? " --plain" : "";
    const preview = values["dry-run"] ? ` --dry-run${output}` : "";
    throw new CommandFailure("refused", "TARGET_NOT_FOUND", "no instance is recorded for this service definition", { target: { space, name }, remedy: `${cli} service start ${shellWord(name)} --space ${shellWord(space)}${preview}`, remedyIsCommand: true });
  }
  if (!id && rows.length > 1 && !values["new-instance"] && canPrompt() && presentation !== "json") {
    const selected = await prompts.select({ message: `Choose the full owned instance of ${oneLine(name)}`, options: rows.map((row) => ({ value: row.name, label: row.name, hint: `${row.record.value.host.name} · ${observeServiceProcess(row.record.value)}` })) });
    if (prompts.isCancel(selected)) return cancelled();
    id = selected;
  }
  // A preset name resolved to another saved name keeps the name the person typed beside it.
  const scope = { space, name, ...(resolved && resolved.requested !== name ? { requested: resolved.requested } : {}) };
  let selected = values["new-instance"] ? undefined : selectServiceInstance(rows, scope, id, mode === "start" || mode === "stop" || mode === "install" || mode === "status" || mode === "logs");
  const target = { ...scope, instanceId: selected?.name ?? null };
  // A reseed this CLI may finish is the start's own work. It passes this gate only when it is the one retained attempt
  // naming the definition; any other attempt still refuses here.
  const recovering = mode === "start" && selected !== undefined && recoverableReseed(space, selected.name, definition) !== undefined &&
    ![...serviceInstallIntents(space), ...serviceUninstallIntents(space)].some(row => row.record.value.definition === name) &&
    serviceUnitActionStore(space).list().every(row => row.record.value.definition !== name || row.name === selected?.name);
  if (["start", "stop", "restart"].includes(mode) && !recovering) assertNoServiceUnitAttempts(space, name);
  if (args.values["abandon-stop"] !== undefined) return abandonServiceStop(args, commandName, definition, selected, target);
  // The owned unit entry runs only a direct process, so an adapter definition's install refuses
  // before anything is allocated.
  if (mode === "install" && definition.record.value.launch.type === "adapter") {
    const launch = definition.record.value.launch;
    throw adapterInstallRefusal(space, name, launch.adapter, launch.options, commandName === "manager" || resolved?.preset === "manager" ? "manager" : undefined, target, args.values);
  }
  if (mode === "install" && values["dry-run"]) return previewNativeInstall(definition, selected, presentation, commandName);
  if (mode === "uninstall" && values["dry-run"]) return previewSystemdUninstall(definition, selected!, presentation, commandName);
  if (mode === "install") {
    if (process.platform !== "linux") throw new CommandFailure("refused", "UNSUPPORTED", "native service installation currently needs the supported Linux user manager; no detached process was substituted", { target });
    const allocated = selected === undefined;
    if (allocated) {
      assertUnitDirectoryInspectable(systemdUserUnitDirectory(), target);
      let cli: string[];
      try { cli = selfArgv(); }
      catch { throw new CommandFailure("refused", "UNSUPPORTED", "the native user unit requires a durable installed Cotal executable before allocating an instance"); }
      if (cli.length !== 2) throw new CommandFailure("refused", "UNSUPPORTED", "the native user unit cannot allocate from a transient loader or extra Node launch flags");
      const launch = definition.record.value.launch;
      if (launch.type === "process") assertSystemdUnitSources({ controlHome: homeCotalDir(), workingDirectory: launch.cwd, searchPath: process.env.PATH ?? "", cli });
    }
    const owned = selected ?? reserveStoppedServiceInstance(definition);
    let installed: ReturnType<typeof installSystemdService>;
    try { installed = installSystemdService(definition, owned); }
    catch (error) {
      if (!allocated) throw error;
      const uncertain = !isCommandFailure(error) || error.outcome === "unknown";
      throw new CommandFailure(uncertain ? "unknown" : "partial", uncertain ? "OPERATION_UNKNOWN" : "OPERATION_PARTIAL", "a stopped full instance was allocated, but its native unit installation did not confirm completion; no second instance or unit attempt was made", { target: { ...target, instanceId: owned.name, installation: isCommandFailure(error) ? error.target : null }, changed: [{ kind: "stopped-instance-allocation", instanceId: owned.name }, ...(isCommandFailure(error) ? error.changed ?? [] : [])], ...(isCommandFailure(error) && error.native ? { native: error.native } : {}), remedy: "inspect the exact allocated instance and retained installation attempt before another action" });
    }
    writeResult(presentation, { command: commandName, target: { ...target, instanceId: owned.name }, result: { kind: "service-install", ...installed, allocatedStoppedInstance: allocated } }, (result): Report => ({ sections: [{ title: "Native service installed", blocks: [
      { kind: "fields", rows: [["Space", result.space], ["Definition", result.definition], ["Instance", result.instanceId], ["Unit", result.unit], ["Unit file", result.unitPath], ["Unit-file state", result.unitFileState], ["Service started", "no"], ["Private generation", result.generation], ["Attempt", result.attemptId]] },
      { kind: "lines", lines: ["The unit-file state was observed enabled without --now. Starting this exact instance is a separate service start action. Effective reboot activation depends on the user manager's login/linger policy and was not verified."] },
    ] }] }));
    return;
  }
  if (mode === "uninstall") {
    if (process.platform !== "linux") throw new CommandFailure("refused", "UNSUPPORTED", "native service removal currently needs the supported Linux user manager; no unit or private store was touched", { target });
    if (!values.yes && (!canPrompt() || presentation === "json")) throw new ConfirmationRequired(yesRequired("native uninstall", presentation === "json"), { target, remedy: `confirm with \`${serviceConfirmCommand("uninstall", name, space, values)}\`, or inspect it with --dry-run` });
    if (!values.yes) {
      const answer = await prompts.confirm({ message: `Disable and remove the exact owned unit for ${oneLine(name)} instance ${selected!.name}? The saved definition remains.`, initialValue: false });
      if (prompts.isCancel(answer) || !answer) return cancelled();
    }
    const removed = uninstallSystemdService(definition, selected!);
    writeResult(presentation, { command: commandName, target: { ...target, instanceId: selected!.name }, result: { kind: "service-uninstall", ...removed } }, (result): Report => ({ sections: [{ title: "Native service uninstalled", blocks: [
      { kind: "fields", rows: [["Space", result.space], ["Definition", result.definition], ["Instance", result.instanceId], ["Unit", result.unit], ["Native load state", result.nativeLoadState], ["Unit removed", "yes"], ["Private store removed", "yes"], ["Definition retained", "yes"], ["Attempt", result.attemptId]] },
      { kind: "lines", lines: ["Only unchanged owned unit and private-store material was removed after the original service stopped. The saved definition and instance record remain."] },
    ] }] }));
    return;
  }
  if (mode === "status") {
    if (!selected) {
      const result = { kind: "service-status", space, definition: name, instanceId: null, recordedState: "not started" };
      writeResult(presentation, { command: commandName, target, result }, (row): Report => ({ sections: [{ title: "Service status", blocks: [{ kind: "fields", rows: [["Definition", row.definition], ["Space", row.space], ["Recorded state", row.recordedState]] }] }] }));
      return;
    }
    const result = instanceProjection(selected);
    const pending = serviceInstallIntentFor(space, selected.name)?.record.value;
    const installIntent = pending ? serviceInstallIntentProjection(pending) : null;
    const removal = serviceUninstallIntentFor(space, selected.name)?.record.value;
    const uninstallIntent = removal ? serviceUninstallIntentProjection(removal) : null;
    const action = serviceUnitActionFor(space, selected.name)?.record.value;
    const unitAction = action ? { attemptId: action.attemptId, unit: action.unit, unitPath: action.unitPath, operation: action.operation, position: action.position, targetGeneration: action.targetGeneration ?? null, updatedAt: action.updatedAt } : null;
    const installObservation = pending ? observeSystemdAttempt(pending) : null;
    const uninstallObservation = removal ? observeSystemdAttempt(removal) : null;
    const actionObservation = action ? observeSystemdAttempt(action) : null;
    const main = {};
    const nativeSupervisor = observeRecordedSupervisor(selected.record.value, result.supervisorRecord, main);
    const exit = systemdServiceExit(selected.record.value, nativeSupervisor, main)?.exit;
    if (exit) result.exit = exit;
    const incomplete = installIntent !== null || uninstallIntent !== null || unitAction !== null || result.supervisorRecord.mechanism !== "none-recorded" && (nativeSupervisor.state !== "observed" || nativeSupervisor.daemonReloadRequired || nativeSupervisor.dropInsReported || nativeSupervisor.mainProcessAttribution === "different-or-unattributed" || nativeSupervisor.mainProcessAttribution === "not-reported" && result.observedProcess === "running");
    writeResult(presentation, { command: commandName, target, result: { kind: "service-status", ...result, listeners: result.observedProcess === "running" ? definitionListeners(definition) ?? null : [], executable: runningExecutable(result), nativeSupervisor, installIntent, uninstallIntent, unitAction, installObservation, uninstallObservation, actionObservation }, warnings: await readinessAddressSurvivors(space, [name]), ...(incomplete ? { completeness: "partial" as const, partial: { message: installIntent ? "A service installation attempt is retained; its submitted or acknowledged effects are not a completed owned supervisor. Inspect its private store and native unit before any retry." : uninstallIntent ? "A native removal attempt is retained; a disabled or missing unit is not proof its private store and receipt were cleaned. Inspect each named step before reconciliation." : unitAction ? "A native service action is retained; its submission and unit state require reconciliation before a new control request." : "The recorded supervisor could not be established as the unchanged complete loaded configuration with an attributed main process. No direct-process fallback or readiness was inferred." } } : {}) }, (row): Report => ({ sections: [
      ...instanceView(row, "Service instance").sections,
      ...(row.supervisorRecord.mechanism === "systemd-user" && row.exit ? [{ title: "Process exit", blocks: [{ kind: "fields" as const, rows: [["Exit code", row.exit.code === null ? "not reported" : String(row.exit.code)], ["Signal", row.exit.signal ?? "not reported"]] as const }] }] : []),
      ...(row.listeners === null || row.listeners.length ? [{ title: "Listeners", blocks: [
        row.listeners ? { kind: "fields" as const, rows: row.listeners.map(listenerRow) } : { kind: "lines" as const, lines: ["The broker's configuration could not be read, so its listeners are not listed."] },
        ...(row.listeners && exposedPlaintext(row.listeners) ? [{ kind: "lines" as const, lines: [{ text: exposedPlaintext(row.listeners)!, tone: "waiting" as const }] }] : []),
      ] }] : []),
      ...(row.installIntent ? [{ title: "Retained installation attempt", blocks: [{ kind: "fields" as const, rows: [["Attempt", row.installIntent.attemptId], ["Unit", row.installIntent.unit], ["Unit file", row.installIntent.unitPath], ["Private store", row.installIntent.privateHome], ["Environment file", row.installIntent.environmentFile], ["Generation", row.installIntent.generation], ["Step", row.installIntent.step], ["Position", row.installIntent.position], ["Last acknowledged", row.installIntent.lastAcknowledgedStep ?? "none"], ["Updated", row.installIntent.updatedAt]] as const }, { kind: "lines" as const, lines: ["A submitted step may have affected the private store or native user manager. No absent unit, safe retry or complete installation was inferred."] }] }] : []),
      ...(row.installObservation ? [{ title: "Installation unit observation", blocks: [{ kind: "fields" as const, rows: [["Unit source", row.installObservation.file], ["Private directory", row.installObservation.privateStore], ["User manager", row.installObservation.native], ["Load state", row.installObservation.loadState ?? "not checked"], ["Active state", row.installObservation.activeState ?? "not checked"], ["Unit-file state", row.installObservation.unitFileState ?? "not checked"], ["Fragment", row.installObservation.fragment], ["Reload needed", row.installObservation.daemonReloadRequired === null ? "not checked" : row.installObservation.daemonReloadRequired ? "reported yes" : "reported no"], ["Observed", row.installObservation.observedAt]] as const }, { kind: "lines" as const, lines: [row.installObservation.reason ?? "This exact-unit read is not an ownership grant or a reservation for another native action."] }] }] : []),
      ...(row.uninstallIntent ? [{ title: "Retained native removal", blocks: [{ kind: "fields" as const, rows: [["Attempt", row.uninstallIntent.attemptId], ["Unit", row.uninstallIntent.unit], ["Unit file", row.uninstallIntent.unitPath], ["Private store", row.uninstallIntent.privateHome], ["Step", row.uninstallIntent.step], ["Position", row.uninstallIntent.position], ["Last acknowledged", row.uninstallIntent.lastAcknowledgedStep ?? "none"], ["Updated", row.uninstallIntent.updatedAt]] as const }, { kind: "lines" as const, lines: ["A disabled or missing unit cannot clear this removal attempt without verifying the private store and final receipt. No native effect was retried."] }] }] : []),
      ...(row.uninstallObservation ? [{ title: "Removal unit observation", blocks: [{ kind: "fields" as const, rows: [["Unit source", row.uninstallObservation.file], ["Private directory", row.uninstallObservation.privateStore], ["User manager", row.uninstallObservation.native], ["Load state", row.uninstallObservation.loadState ?? "not checked"], ["Active state", row.uninstallObservation.activeState ?? "not checked"], ["Unit-file state", row.uninstallObservation.unitFileState ?? "not checked"], ["Fragment", row.uninstallObservation.fragment], ["Reload needed", row.uninstallObservation.daemonReloadRequired === null ? "not checked" : row.uninstallObservation.daemonReloadRequired ? "reported yes" : "reported no"], ["Observed", row.uninstallObservation.observedAt]] as const }, { kind: "lines" as const, lines: [row.uninstallObservation.reason ?? "This exact-unit read is not proof that the private store or supervisor receipt was removed."] }] }] : []),
      ...(row.unitAction ? [{ title: "Retained native action", blocks: [{ kind: "fields" as const, rows: [["Attempt", row.unitAction.attemptId], ["Unit", row.unitAction.unit], ["Unit file", row.unitAction.unitPath], ["Operation", row.unitAction.operation], ["Position", row.unitAction.position], ["Target generation", row.unitAction.targetGeneration ?? "not applicable"], ["Updated", row.unitAction.updatedAt]] as const }, { kind: "lines" as const, lines: ["A returned native request and settled service process are separate observations. This retained action does not authorize a retry."] }] }] : []),
      ...(row.actionObservation ? [{ title: "Action unit observation", blocks: [{ kind: "fields" as const, rows: [["Unit source", row.actionObservation.file], ["Private directory", row.actionObservation.privateStore], ["User manager", row.actionObservation.native], ["Load state", row.actionObservation.loadState ?? "not checked"], ["Active state", row.actionObservation.activeState ?? "not checked"], ["Unit-file state", row.actionObservation.unitFileState ?? "not checked"], ["Fragment", row.actionObservation.fragment], ["Reload needed", row.actionObservation.daemonReloadRequired === null ? "not checked" : row.actionObservation.daemonReloadRequired ? "reported yes" : "reported no"], ["Observed", row.actionObservation.observedAt]] as const }, { kind: "lines" as const, lines: [row.actionObservation.reason ?? "This read does not establish whether a submitted start, stop or reseed committed its own terminal result."] }] }] : []),
      ...(row.supervisorRecord.mechanism === "none-recorded" ? [] : [{ title: "Native supervisor observation", blocks: [{ kind: "fields" as const, rows: [["Observation", row.nativeSupervisor.state], ["Observed at", row.nativeSupervisor.observedAt], ["Unit", row.nativeSupervisor.unit ?? "not established"], ["Load state", row.nativeSupervisor.loadState ?? "not established"], ["Active state", row.nativeSupervisor.activeState ?? "not established"], ["Substate", row.nativeSupervisor.subState ?? "not established"], ["Unit-file state", row.nativeSupervisor.unitFileState ?? "not established"], ["Main PID", row.nativeSupervisor.mainPid === null ? "not reported or not established" : String(row.nativeSupervisor.mainPid)], ["Main process attribution", row.nativeSupervisor.mainProcessAttribution], ["Invocation", row.nativeSupervisor.invocationId ?? "not reported"], ["Reload required", row.nativeSupervisor.daemonReloadRequired === null ? "not checked" : row.nativeSupervisor.daemonReloadRequired ? "reported yes" : "reported no"], ["Drop-ins", row.nativeSupervisor.dropInsReported === null ? "not checked" : row.nativeSupervisor.dropInsReported ? "reported; contents not verified" : "none reported"]] as const }, { kind: "lines" as const, lines: [row.nativeSupervisor.reason ?? "This is one native user-manager observation, not a process/endpoint readiness response or a reservation. Unit-file state is reported as received; it is not independently proved login/reboot autostart. No reload, unit action or process signal was performed."] }] }]),
      // A process that ended after readiness has no observed exit code or signal; name its log.
      ...(row.idleExited ? [{ title: "Next", blocks: [{ kind: "commands" as const, items: [{ command: row.definition === "manager" ? `cotal manager start --space ${shellWord(row.space)}` : `cotal service start ${shellWord(row.definition)} --space ${shellWord(row.space)}`, description: "Start it again" }] }] }] : []),
      ...(row.recordedState === "running" && row.observedProcess === "gone" && row.supervisorRecord.mechanism === "none-recorded" && !row.foreground && !row.idleExited ? [{ title: "Next", blocks: [{ kind: "commands" as const, items: [{ command: `cotal service logs ${row.definition} --space ${oneLine(row.space)} --instance ${row.instanceId}`, description: "Its process ended with no recorded stop, exit code or signal; read what it logged" }] }] }] : []),
    ] }));
    return;
  }
  if (mode === "logs") {
    if (!selected) {
      const cli = seedWriterKind() === "checkout" ? selfArgv().map(shellWord).join(" ") : displayCmd();
      throw new CommandFailure("refused", "TARGET_NOT_FOUND", "no instance is recorded for this service definition, so there is no log to read. An instance must run before it can produce a log.", {
        remedy: `${cli} service status ${shellWord(name)} --space ${shellWord(space)} --plain`, remedyIsCommand: true,
      });
    }
    const recorded = instanceProjection(selected!).supervisorRecord;
    if (recorded.mechanism !== "none-recorded") {
      const tail = values.tail === undefined ? 100 : Number(values.tail);
      if (values.follow) return followServiceJournal(selected!, recorded, presentation, tail);
      const result = readServiceJournal(selected!, recorded, tail);
      writeResult(presentation, { command: commandName, target, result, ...(result.partial ? { completeness: "partial" as const, partial: { message: "Only bounded readable records from the original invocation are shown; a native query, diagnostic, record or byte boundary remains incomplete. Native diagnostic bodies were withheld." } } : {}) }, (row): Report => ({ sections: [{ title: "Original service invocation journal", blocks: [
        { kind: "fields", rows: [["Definition", name], ["Space", space], ["Instance", selected!.name], ["Unit", row.unit], ["Invocation", row.invocationId], ["Boot", row.boot], ["Original launch", row.launchRequestId], ["Scope", row.scope], ["Records", String(row.entries.length)], ["Requested tail", String(row.requestedTail)]] },
        { kind: "lines", lines: row.entries.length ? row.entries.map((item) => `${item.realtimeUs}  ${item.cursor}  ${(typeof item.message === "string" ? item.message : JSON.stringify(item.message)).split("\n").map(oneLine).join("\n")}`) : ["No matching records in this bounded readable query. This is not proof that the invocation produced no output."] },
        { kind: "lines", lines: ["Journal retention and access completeness are not established. Messages may contain secrets; this is a local authorized read, not a redacted log or upload. No current or replacement invocation was adopted, no direct-child file was read, and the service was not controlled."] },
      ] }] }));
      return;
    }
    if (definition.record.value.launch.type === "adapter") {
      const launch = definition.record.value.launch, adapter = resolveServiceAdapter(launch.adapter, launch.options, false);
      if (!controlsRecordedAdapter(selected!.record.value, adapter) || !adapter.declaration.capabilities.logs) throw new CommandFailure("refused", "UNSUPPORTED", "the pinned adapter does not declare log access through this controller, or its declaration changed; no different provider was loaded", { target });
    }
    const tail = values.tail === undefined ? 100 : Number(values.tail);
    if (values.follow) return followServiceLog(selected!, presentation, tail);
    // A tail that returned every line asked for is complete, even when earlier bytes were not read.
    const row = instanceProjection(selected!), log = readServiceLog(space, selected!.name, tail, !row.foreground);
    writeResult(presentation, { command: commandName, target, result: { kind: "service-logs", instance: row, ...log, encoding: "utf8-with-replacement", collection: row.foreground ? "foreground output is not captured in this log" : "owned background stdout/stderr" }, ...(log.omittedBytes && log.lines.length < tail ? { completeness: "partial", partial: { message: "The 16 MiB bounded read holds fewer lines than the requested tail; earlier bytes were omitted." } } : {}) }, (result): Report => ({ sections: [{ title: "Service log tail", blocks: [{ kind: "fields", rows: [["Definition", name], ["Instance", row.instanceId], ["Host", row.executionHost], ["Collection", result.collection], ["Encoding", result.encoding]] }, { kind: "lines", lines: result.lines.length ? result.lines : ["No captured log lines in this bounded read."] }, { kind: "lines", lines: [{ text: "Service-produced output may contain secrets. This is a local authorized read, not a secret-redacted log or an upload.", tone: "hint" }] }] }] }));
    return;
  }
  const supervisor = selected ? instanceProjection(selected).supervisorRecord : null;
  if (supervisor && supervisor.mechanism !== "none-recorded" && ["start", "stop", "restart"].includes(mode)) {
    if (supervisor.mechanism !== "systemd-user" || process.platform !== "linux") throw new CommandFailure("refused", "UNSUPPORTED", "this recorded supervisor has no supported native controller on this platform; no direct process fallback was used", { target: { ...target, mechanism: supervisor.mechanism } });
    if (values.foreground || values["with-agents"] || values["new-instance"]) throw new CommandFailure("refused", "USAGE_INVALID", "a recorded native direct-process unit does not accept foreground, agent-reap or new-instance options", { target });
    if (values["dry-run"]) {
      const row = instanceProjection(selected!);
      const native = observeRecordedSupervisor(selected!.record.value, row.supervisorRecord);
      writeResult(presentation, { command: commandName, target, result: { kind: "service-native-operation-preview", operation: mode, dryRun: true, instance: row, native, changed: false }, completeness: "partial", partial: { message: "This exact-unit status read reserves no native state or process identity. A real action rechecks its receipt, source and native invocation before submission." } }, (): Report => ({ sections: [{ title: "Native service operation preview", blocks: [{ kind: "fields", rows: [["Action", mode], ["Definition", name], ["Instance", selected!.name], ["Unit", row.supervisorRecord.unit ?? "not recorded"], ["Unit state", native.activeState ?? native.state], ["Autostart", native.unitFileState ?? "not checked"], ["Process", row.observedProcess]] }, { kind: "lines", lines: ["No native request, process signal or private-store seed ran. This observation does not authorize a later action without fresh checks."] }] }] }));
      return;
    }
    if ((mode === "stop" || mode === "restart") && !values.yes && (!canPrompt() || presentation === "json")) throw new ConfirmationRequired(`${mode} requires --yes outside an interactive terminal`, { target, remedy: `confirm with \`${serviceConfirmCommand(mode, name, space, values)}\`, or preview it with --dry-run` });
    if ((mode === "stop" || mode === "restart") && !values.yes) {
      const answer = await prompts.confirm({ message: `${mode === "stop" ? "Stop" : "Restart"} the exact owned unit ${supervisor.unit} for ${oneLine(name)} instance ${selected!.name}?`, initialValue: false });
      if (prompts.isCancel(answer) || !answer) return cancelled();
    }
    let stopped: Awaited<ReturnType<typeof controlSystemdService>> | undefined;
    let result: Awaited<ReturnType<typeof controlSystemdService>>;
    if (mode === "restart") {
      stopped = await controlSystemdService(definition, selected!, "stop");
      try { result = await controlSystemdService(definition, stopped.instance, "start"); }
      catch (error) {
        const uncertain = !isCommandFailure(error) || error.outcome === "unknown";
        throw new CommandFailure(uncertain ? "unknown" : "partial", uncertain ? "OPERATION_UNKNOWN" : "OPERATION_PARTIAL", "the original owned unit was stopped, but its replacement did not confirm startup; neither unit action was retried", { target: { ...target, unit: supervisor.unit, stoppedAttemptId: stopped.attemptId, next: isCommandFailure(error) ? error.target : null }, changed: stopped.noOp ? isCommandFailure(error) ? error.changed ?? [] : [] : [{ kind: "native-unit-stopped", instanceId: selected!.name, attemptId: stopped.attemptId }, ...(isCommandFailure(error) ? error.changed ?? [] : [])], ...(isCommandFailure(error) && error.native ? { native: error.native } : {}), remedy: "inspect the exact original unit and both retained native action attempts before another start" });
      }
    } else result = await controlSystemdService(definition, selected!, mode as "start" | "stop");
    const row = instanceProjection(result.instance), native = observeRecordedSupervisor(result.instance.record.value, row.supervisorRecord);
    writeResult(presentation, { command: commandName, target, result: { kind: `service-${mode}`, ...row, nativeSupervisor: native, nativeAttemptId: result.attemptId, originalStopAttemptId: stopped?.attemptId ?? null, reseed: result.reseed ?? null }, noOp: result.noOp }, (data): Report => ({ sections: [
      ...instanceView(data, mode === "stop" ? "Owned native unit stopped" : "Owned native unit started").sections,
      { title: "Native unit result", blocks: [{ kind: "fields", rows: [["Unit", supervisor.unit ?? "not recorded"], ["Active state", data.nativeSupervisor.activeState ?? "not checked"], ["Autostart", data.nativeSupervisor.unitFileState ?? "not checked"], ["Native attempt", data.nativeAttemptId ?? "no-op"], ["Private reseed", data.reseed?.noOp === false ? `completed ${data.reseed.generation}` : "not requested"]] }] },
    ] }));
    return;
  }
  const prepared = mode === "start" || mode === "restart" ? prepareProcessService(definition) : undefined;
  if (prepared?.adapter) {
    const adapter = prepared.adapter;
    const unsupported = [values["new-instance"] && !adapter.declaration.capabilities.multiInstance ? "--new-instance" : null, values.foreground && !adapter.declaration.capabilities.foreground ? "--foreground" : null].filter(Boolean).join(" and ");
    if (unsupported) throw new CommandFailure("refused", "UNSUPPORTED", `The adapter does not support ${unsupported}. No provider code was loaded.${values["dry-run"] ? ` Retry without ${unsupported}, keeping --dry-run and the rest of the command unchanged.` : ""}`, { target });
    if (selected && !controlsRecordedAdapter(selected.record.value, adapter)) throw new CommandFailure("refused", "CONFLICT", "the selected instance pins a different adapter declaration or package version; it was not stopped or adopted", { target });
  }
  const declaredStop = prepared?.adapter ?? (definition.record.value.launch.type === "adapter" ? resolveServiceAdapter(definition.record.value.launch.adapter, definition.record.value.launch.options, false) : undefined);
  if (values["with-agents"] && declaredStop?.declaration.stop !== "native") throw new CommandFailure("refused", "UNSUPPORTED", "--with-agents requires this selected adapter's native stop policy; generic descendant signals are not supported", { target });
  if (mode === "stop" && !selected) {
    const result = { kind: "service-stop", space, definition: name, instanceId: null, dryRun: values["dry-run"] === true };
    writeResult(presentation, { command: commandName, target, result, noOp: true }, (): Report => ({ sections: [{ title: "Service was not running; nothing was stopped", blocks: [{ kind: "fields", rows: [["Definition", name], ["Instance", "not recorded"]] }] }] }));
    return;
  }
  const launch = definition.record.value.launch;
  let rosterValid = true;
  if (launch.type === "adapter" && launch.adapter === STACK_ADAPTER.manager && (mode === "restart" || mode === "start" && (!selected || observeServiceProcess(selected.record.value) !== "running"))) {
    assertManagerStartOptions(space, launch.options);
    if (mode === "start" && !resolved?.saved) rosterValid = checkManagerStartRoster(values["dry-run"] ? args.values.roster ?? launch.options.roster : launch.options.roster, target, values["dry-run"] === true);
  }
  if (values["dry-run"]) {
    const idleExitRefusal = mode === "start" && values["idle-exit"] !== undefined ? processServiceIdleExitRefusal(launch) : undefined;
    const canAllocate = rosterValid && !idleExitRefusal;
    const row = selected ? instanceProjection(selected) : null;
    if (row && !["running", "gone", "previous-boot", "foreign-pid"].includes(row.observedProcess)) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "the selected instance is unresolved or foreign; a safe process effect cannot be previewed", { target });
    // A generic stop signals the process group a background start made the process lead, and only the
    // process otherwise; a native or kernel stop follows its own policy, so it gets no such line.
    const pid = selected?.record.value.process?.pid, stopPolicy = declaredStop?.declaration.stop;
    const leads = pid !== undefined && processGroupOf(pid) === pid;
    const stopSignal = mode !== "start" && stopPolicy !== "native" && stopPolicy !== "kernel-exit" && row?.observedProcess === "running" && pid !== undefined
      ? { scope: leads ? "process-group" as const : "process" as const, pid, processes: leads ? processGroupMembers(pid).length : 1, graceMs: PROCESS_STOP_GRACE_MS }
      : null;
    // A broker's stop refuses while it would cut off another service of the space. The preview reads
    // the same records and names that refusal as a warning, as bare `down --dry-run` names its own.
    const blocked = mode !== "start" && row?.observedProcess === "running" && launch.type === "adapter" && launch.adapter === "nats-broker" ? brokerStopBlocked(canonicalRoot(String(launch.options.root)), space, selected!.name) : undefined;
    const warnings = blocked ? [{ code: blocked.code, target: blocked.target, message: `the real ${mode} would refuse: ${blocked.message}; ${blocked.remedy}` }]
      : idleExitRefusal ? [{ code: "USAGE_INVALID" as const, target, message: `The real start would refuse: ${idleExitRefusal}. Remove \`--idle-exit\` and its value.` }] : [];
    writeResult(presentation, { command: commandName, target, result: { kind: "service-operation-preview", operation: mode, dryRun: true, instance: row, newInstanceWouldBeAllocated: mode === "start" && !selected && canAllocate, allocated: false, signalled: false, launch: definition.record.value.launch.type, readiness: definition.record.value.readiness.type, osSupervisor: "not-checked", recordedSupervisor: row?.supervisor ?? null, adapter: prepared?.adapter?.pin ?? selected?.record.value.adapter ?? null, providerCodeLoaded: false, stopSignal }, ...(warnings.length ? { warnings } : {}) }, (result): Report => ({ sections: [{ title: "Service operation preview", blocks: [{ kind: "fields", rows: [["Action", result.operation], ["Definition", name], ["Space", space], ["Instance", row?.instanceId ?? (canAllocate ? "would be assigned; not allocated" : "would not be allocated")], ["Process observation", row?.observedProcess ?? "no instance selected"], ["Readiness policy", result.readiness], ["Recorded supervisor", result.recordedSupervisor ?? "no instance selected"], ["Supervisor discovery", result.osSupervisor], ...(stopSignal ? [["Stop signal", stopSignalText(stopSignal)] as [string, string]] : [])] }, { kind: "lines", lines: [...(stopSignal?.scope === "process-group" ? ["The stop signals the whole process group, so a descendant still in it, such as a server its shell backgrounded, stops too. One that left the group, such as with setsid, is not signalled."] : []), "No provider code was imported, no process was launched or signalled and no instance record was created. Cached adapter metadata is not a resolved executable launch plan. No native endpoint readiness, manager-impact query or descendant cleanup was inferred. A native stop still requires its live caller-scoped preflight and confirmation."] }] }] }));
    return;
  }
  // A restart whose original process is already gone stops nothing, so it asks for nothing.
  const confirmStop = mode === "stop" || mode === "restart" && !["gone", "previous-boot", "foreign-pid"].includes(observeServiceProcess(selected!.record.value));
  if (confirmStop && !values.yes && (!canPrompt() || presentation === "json")) throw new ConfirmationRequired(yesRequired(mode, presentation === "json"), { target, remedy: `confirm with \`${serviceConfirmCommand(mode, name, space, values, presentation)}\`, or preview it with --dry-run` });
  if (mode === "restart") assertRestartAdmitted(definition);
  if (mode === "stop" || mode === "restart") selected = await settlePublishedStop(definition, selected!);
  let nativePlan: Awaited<ReturnType<typeof prepareNativeServiceStop>> | undefined;
  try { nativePlan = mode === "stop" || mode === "restart" ? await prepareNativeServiceStop(definition, selected!, values["with-agents"] === true) : undefined; }
  catch (error) {
    // The stop's credential could not be recorded, so nothing was submitted, as `down` refuses it.
    if (!storeRefusedWrite(error)) {
      const disabled = jetStreamDisabled(root, space);
      const issuance = preparationTimeout(error) ?? error;
      if (!disabled || isCommandFailure(issuance) && issuance.outcome !== "unknown") throw error;
      throw jetStreamDisabledRefusal(disabled, root, space, `stopping ${oneLine(name)} needs a credential whose issuance record the broker cannot store`, "nothing was stopped", target, selected!.record.value.process?.pid);
    }
    let store: { path: string; cap?: number } | undefined;
    try { store = recordedStore(root, space); } catch { store = undefined; }
    const pid = mode === "stop" ? selected!.record.value.process?.pid : undefined;
    throw fullStoreStopRefusal(oneLine(name), store, "nothing was stopped", target, `make room with \`cotal history clear --space ${space} --yes\`, which purges all of this space's channel history, then run \`cotal svc ${mode} ${oneLine(name)} --space ${space} --yes\`${pid !== undefined ? `; to keep that history, end it on this host with kill -TERM ${pid}, which stops its agents by its default policy` : ""}`);
  }
  const kernelPlan = mode === "stop" || mode === "restart" ? await prepareKernelServiceStop(definition, selected!) : undefined;
  // The impact is the first report the operation prints, so it carries the space's Mesh line.
  const impact = [...(nativePlan ? nativeImpactView(nativePlan).sections : []), ...(kernelPlan ? kernelImpactView(kernelPlan).sections : [])];
  if (impact.length && presentation !== "json") console.log(renderReport({ space, sections: impact }, presentation, process.stdout));
  if (confirmStop && !values.yes) {
    const answer = await prompts.confirm({ message: `${mode === "stop" ? "Stop" : "Restart"} ${oneLine(name)} instance ${selected!.name} on ${oneLine(selected!.record.value.host.name)}? ${nativePlan ? "Apply the displayed native seat policy only if its full scope is unchanged." : kernelPlan ? "Signal only the displayed broker process, only if its scope is unchanged." : "Only its pinned direct process is controlled."}`, initialValue: false });
    if (prompts.isCancel(answer) || !answer) return cancelled();
  }
  if (mode === "stop") {
    const stopped = await stopProcessService(definition, selected!, undefined, { plan: nativePlan, withAgents: values["with-agents"] === true }, { plan: kernelPlan });
    const result = instanceProjection(stopped.instance);
    writeResult(presentation, { command: commandName, target, result: { kind: "service-stop", ...result, originalIncarnationGone: true, impact: nativePlan ?? kernelPlan ?? null, cleanup: result.nativeStop?.cleanup ?? result.kernelStop?.cleanup ?? "not-checked" }, warnings: await readinessAddressSurvivors(space, [name]), noOp: stopped.noOp }, (row) => instanceView(row, stopped.noOp ? "Service was not running; nothing was stopped" : row.kernelStop ? "Original broker process exited" : "Service stopped"));
    return;
  }
  // A progress notice, on stderr with the child's own failure line and the refusal, so that stream reads in order.
  if (values.foreground) console.error(renderReport({ space, sections: [{ title: "Foreground service lifetime", blocks: [
    { kind: "fields", rows: [["Definition", name], ["Space", space], ["Instance", selected?.name ?? "assigned once at launch"], ["Execution", "owned terminal-bound process; not a detachable view"], ["Output", "this terminal; not captured in the background log"]] },
    { kind: "lines", lines: ["Ctrl-C or terminal loss may end this process and its native in-process work. Controlled shutdown uses the selected process identity and declared stop policy. An external kill or interrupted startup is not a confirmed stop or proof of descendant, registration or authority cleanup."] },
  ] }] }, presentation === "plain" ? "plain" : "rich", process.stderr));
  let started: Awaited<ReturnType<typeof startProcessService>>;
  if (mode === "restart") {
    const hold = store.pin(definition);
    let stopped: Awaited<ReturnType<typeof stopProcessService>> | undefined;
    try {
      // Checked again after the confirmation, which can wait; still nothing has been stopped.
      assertRestartAdmitted(definition);
      stopped = await stopProcessService(definition, selected!, hold, { plan: nativePlan, withAgents: values["with-agents"] === true }, { plan: kernelPlan });
      started = await startProcessService(definition, { instance: stopped.instance.name }, hold);
    } catch (error) {
      if (!stopped) throw error;
      const uncertain = !isCommandFailure(error) || error.outcome === "unknown";
      // The replacement's own failure says what it saw, such as the exit code of a process that exited at once.
      const why = isCommandFailure(error) ? `: ${error.message}` : "";
      throw new CommandFailure(uncertain ? "unknown" : "partial", uncertain ? "OPERATION_UNKNOWN" : "OPERATION_PARTIAL", `the original process is gone, but the replacement did not confirm readiness${why}; it was not retried`, { target, changed: [instanceProjection(stopped.instance)], ...(isCommandFailure(error) && error.native ? { native: error.native } : {}), remedy: (isCommandFailure(error) ? error.remedy : undefined) ?? "inspect the retained original instance ID and its latest launch request before another start" });
    } finally { hold.release(); }
  } else {
    const release = values.foreground ? undefined : reportOnInterrupt(presentation, commandName, () => interruptedStart(name, space, selected?.name));
    try { started = await startProcessService(definition, { ...(id ? { instance: id } : {}), newInstance: values["new-instance"] === true, foreground: values.foreground === true, ...(values["idle-exit"] !== undefined ? { managerIdleExit: Number(values["idle-exit"]) } : {}) }); }
    finally { release?.(); }
  }
  const result = instanceProjection(started.instance);
  const noOpen = args.values["no-open"] === true;
  const { refreshedSessionPath, browserWarnings } = mode === "start" && prepared?.adapter?.pin.name === WEB_SERVICE_ADAPTER && !values.foreground && (!noOpen || started.noOp)
    ? await handoffDashboardBrowser(space, name, started.instance, result.foreground, noOpen)
    : { refreshedSessionPath: undefined, browserWarnings: [] };
  writeResult(presentation, { command: commandName, target: { ...target, instanceId: result.instanceId }, result: { kind: mode === "restart" ? "service-restart" : "service-start", ...result, ...(mode === "restart" ? { originalStopImpact: nativePlan ?? kernelPlan ?? null } : {}), ...(resolved ? { presetDefinition: resolved.saved } : {}) }, noOp: started.noOp && !refreshedSessionPath, warnings: browserWarnings }, (row) => {
    const view = instanceView(row, started.noOp ? "Already running; nothing was started" : row.nativeEndpoint ? "Owned process running; native adapter readiness recorded" : row.reportedListener ? "Owned broker process reported its listener" : row.readinessObservation === "http-reachable" ? "Owned process running; HTTP reachable" : "Owned service process running");
    // A background child reports how to reach it, such as the dashboard's bootstrap file, in its own log.
    if (values.foreground) return view;
    // One instance of a definition needs no instance or space on the line that reads it. A space named
    // with --space stays on the stop line and the manager's lines, since a bare one from this folder can
    // resolve to another (#7346, #7642).
    const only = serviceInstances(space, name).length === 1;
    const named = args.values.space ? ` --space ${oneLine(row.space)}` : "";
    const logs = commandName === "manager" ? `cotal manager logs${named}` : only && !args.values.space ? `cotal service logs ${row.definition}` : `cotal service logs ${row.definition} --space ${oneLine(row.space)} --instance ${row.instanceId}`;
    const stop = commandName === "manager" ? `cotal manager stop${named}` : `cotal service stop ${row.definition}${named}`;
    if (row.foreground) return { sections: [...view.sections, { title: "Next", blocks: [{ kind: "lines", lines: [refreshedSessionPath ? `Private browser bootstrap file: ${oneLine(refreshedSessionPath)}` : "Read the service's startup output in the original foreground terminal."] }, { kind: "commands", items: [{ command: stop, description: "Stop it" }] }] }] };
    return { sections: [...view.sections, { title: "Next", blocks: [{ kind: "commands", items: [{ command: logs, description: "Read the service's own startup output, including how to reach it when it reports that" }, { command: stop, description: "Stop it" }] }] }] };
  });
  if (values.foreground && started.child && started.exit) {
    let signal: "SIGINT" | "SIGTERM" | undefined;
    let finishShutdown!: () => void;
    const shutdownDone = new Promise<void>((resolve) => { finishShutdown = resolve; });
    let shutdown: Promise<void> | undefined;
    const close = (received: "SIGINT" | "SIGTERM") => {
      signal = received;
      shutdown ??= (async () => {
        try {
          const current = serviceInstanceStore(space).read(started.instance.name);
          if (!current || current.record.value.launchRequestId !== started.instance.record.value.launchRequestId) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the foreground incarnation changed; its successor was not signalled");
          // A native adapter stops only through its request-bound handoff with the sparing default. The
          // signal this terminal-bound process received is the confirmation, as for a foreground stack.
          await stopProcessService(definition, current, undefined, { plan: await prepareNativeServiceStop(definition, current), withAgents: false });
        } catch (error) {
          // A signal sent to the whole process group also reaches the child, which stops itself. A stop
          // that raced that exit has nothing left to report: the exit below records how it ended.
          if (started.exit!.observed()) return;
          const failure = isCommandFailure(error) ? error : new CommandFailure("unknown", "OPERATION_UNKNOWN", "foreground shutdown did not confirm the owned process exit; its record was retained");
          process.stderr.write(`${renderReport(commandFailureReport(failure), presentation === "plain" ? "plain" : "rich", process.stderr)}\n`);
        } finally { finishShutdown(); }
      })();
    };
    const interrupt = () => close("SIGINT");
    const terminate = () => close("SIGTERM");
    process.on("SIGINT", interrupt); process.on("SIGTERM", terminate);
    try {
      await Promise.race([started.exit.done, shutdownDone]);
      if (shutdown) await shutdown;
      if (signal && !started.exit.observed()) { process.exitCode = foregroundServiceSignalExit(signal); return; }
      const exit = started.exit.result();
      // Wait for a concurrent stop to record its receipt before adding the child's exit status.
      const hold = store.pin(definition);
      try {
        const instances = serviceInstanceStore(space), current = instances.read(started.instance.name);
        const value = current?.record.value, startedValue = started.instance.record.value;
        // A stop still unsettled after releasing the hold keeps its record. A native child that exited
        // with no native stop receipt, such as a crash or a stop it began on its own signal, is settled
        // as a background child's exit is: `failed`, which the next start relaunches. A `stopped`
        // record without that receipt is one no start, stop or remove accepts.
        if (current && value && value.launchRequestId === startedValue.launchRequestId && value.process?.pid === startedValue.process?.pid && value.process?.token === startedValue.process?.token && value.state !== "stopping" && !retainedStopRequest(value)) instances.commit(current.name, current, { ...value, state: value.nativeStopRequired && !value.nativeStop ? "failed" : "stopped", readiness: "not-checked", adapterReadiness: undefined, exit, updatedAt: new Date().toISOString() });
      } finally { hold.release(); }
      process.exitCode = signal ? foregroundServiceSignalExit(signal) : exit.code === 0 ? 0 : 5;
    } catch (error) {
      if (isCommandFailure(error)) process.stderr.write(`${renderReport(commandFailureReport(error), presentation === "plain" ? "plain" : "rich", process.stderr)}\n`);
      throw error;
    } finally { process.off("SIGINT", interrupt); process.off("SIGTERM", terminate); }
  }
  function cancelled(): void { writeResult(presentation, { command: commandName, target: { space, name }, result: { kind: "service-operation", changed: false }, noOp: true }, (): Report => ({ sections: [{ title: "Service unchanged", blocks: [{ kind: "lines", lines: ["No service process or record was changed by this operation."] }] }] })); }
}
