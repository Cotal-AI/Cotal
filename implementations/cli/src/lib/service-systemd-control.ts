import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { CommandFailure, isCommandFailure } from "@cotal-ai/workspace";
import { seedGeneration } from "../seed/paths.js";
import { selfArgv } from "./self-exec.js";
import { assertPrivateSystemdGeneration } from "./service-private-seed.js";
import { reseedSystemdService } from "./service-systemd-reseed.js";
import { serviceDefinitionStore, type ServiceDefinitionSnapshot } from "./service-definitions.js";
import { serviceInstallIntentFor } from "./service-install-intent.js";
import { serviceUninstallIntentFor } from "./service-uninstall-intent.js";
import { instanceProjection, observeServiceProcess, processServiceHost, serviceInstanceStore, type ServiceInstanceSnapshot } from "./service-instances.js";
import { serviceReadiness } from "./service-process.js";
import { assertSystemdSource } from "./service-systemd-files.js";
import { exactSystemdUnit, observeRecordedSupervisor, settledSystemdUnit, submitSystemdUnitControl, systemdServiceExit } from "./service-systemd.js";
import { serviceSupervisorStore } from "./service-supervision.js";
import { advanceServiceUnitAction, beginServiceUnitAction, serviceUnitActionFor, serviceUnitActionStore, type ServiceUnitAction } from "./service-unit-action.js";

/** A Type=simple unit is active during its Node entry as well as after replacement. */
function nativeEntryReplaced(pid: number, instanceId: string): boolean {
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    const name = args.indexOf("__service-unit");
    const instance = args.indexOf("--instance", name + 1);
    return args[0] !== "" && !(name >= 0 && instance > name && args[instance + 1] === instanceId);
  } catch { return false; }
}

function assertNativeStopCurrent(selected: ServiceInstanceSnapshot, invocation: string | null): void {
  const current = serviceInstanceStore(selected.record.value.space).read(selected.name);
  const native = current && observeRecordedSupervisor(current.record.value, instanceProjection(current).supervisorRecord);
  if (!current || current.hash !== selected.hash || !native || !exactSystemdUnit(native) || native.activeState !== "active" ||
      native.invocationId !== invocation || native.mainProcessAttribution !== "service-process" && native.mainProcessAttribution !== "launcher")
    throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "the original active unit changed before stop submission; no unit stop was submitted");
}

/** The OS controls an already recorded unit, never an executable inferred from the definition
 *  name. Startup may update the instance from inside the unit, so no instance writer lock is held
 *  across a systemctl start request. A retained action blocks every new control request. */
export async function controlSystemdService(definition: ServiceDefinitionSnapshot, selected: ServiceInstanceSnapshot, operation: "start" | "stop") {
  const space = definition.record.value.space, id = selected.name;
  const definitions = serviceDefinitionStore(space), instances = serviceInstanceStore(space);
  const recorded = operation === "start" ? serviceSupervisorStore(space).read(id)?.record.value : undefined;
  const reseed = recorded && recorded.seededGeneration !== seedGeneration() && observeServiceProcess(selected.record.value) !== "running" ? reseedSystemdService(definition, selected) : null;
  const definitionHold = definitions.pin(definition);
  let instanceHold: ReturnType<typeof instances.pin> | undefined;
  let action: ReturnType<typeof beginServiceUnitAction> | undefined;
  let unit: string | undefined, unitPath: string | undefined, unitSha256: string | undefined;
  let priorInvocation: string | null = null;
  try {
    if (serviceInstallIntentFor(space, id) || serviceUninstallIntentFor(space, id) || serviceUnitActionFor(space, id)) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "an incomplete installation, removal or native action is retained; the unit was not controlled");
    const receipt = serviceSupervisorStore(space).read(id)?.record.value;
    const host = processServiceHost();
    let value = selected.record.value;
    if (!receipt || receipt.mechanism !== "systemd-user" || receipt.instanceId !== id || receipt.space !== space || receipt.definition !== definition.name || receipt.definitionRevision !== definition.record.revision || receipt.machine !== host.machine || receipt.uid !== host.uid || value.host.machine !== host.machine || value.host.uid !== host.uid || value.definitionRevision !== definition.record.revision) throw new CommandFailure("refused", "CONFLICT", "the selected instance has no exact same-host systemd supervisor receipt at this definition revision");
    unit = receipt.unit; unitPath = receipt.unitPath; unitSha256 = receipt.unitSha256;
    try { assertSystemdSource(unitPath, unitSha256); }
    catch { throw new CommandFailure("refused", "CONFLICT", "the recorded unit file could not be read as unchanged private physical bytes; no native action was submitted"); }
    const projected = instanceProjection(selected);
    const main = {};
    const native = observeRecordedSupervisor(value, projected.supervisorRecord, main);
    if (!exactSystemdUnit(native)) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "the native unit does not have its unchanged loaded and enabled configuration; no action was submitted");
    priorInvocation = native.invocationId;
    const exit = systemdServiceExit(value, native, main);
    if (exit && (value.state !== exit.state || !value.exit)) {
      const saved = instances.commit(id, selected, { ...value, ...exit, updatedAt: native.observedAt });
      const current = instances.read(id);
      if (!current || saved?.revision !== current.record.revision) throw new CommandFailure("refused", "CONFLICT", "the selected local record changed; no new native request was submitted");
      selected = current;
      value = current.record.value;
    }
    instanceHold = instances.pin(selected);
    if (serviceInstallIntentFor(space, id) || serviceUninstallIntentFor(space, id) || serviceUnitActionFor(space, id)) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "an incomplete installation, removal or native action is retained; the unit was not controlled");
    const observed = observeServiceProcess(value);
    const terminal = settledSystemdUnit(value, native, exit);
    const live = native.activeState === "active" && native.invocationId === value.supervisorInvocationId && observed === "running";
    if (operation === "start") {
      if (live && native.mainProcessAttribution === "service-process" && ["starting", "running"].includes(value.state)) return { instance: selected, unit, operation, attemptId: null, reseed: null, noOp: true as const };
      if (!terminal) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "the original instance is not settled and stopped under an inactive unit; no duplicate process was requested");
      if (receipt.seededGeneration !== seedGeneration()) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "the installed private extension store belongs to another CLI generation; update and reseed it while this unit is stopped before native start");
      let cli: string[];
      try { cli = selfArgv(); }
      catch { throw new CommandFailure("refused", "UNSUPPORTED", "the current executable is not a durable Cotal entry for this owned unit"); }
      if (cli.length !== 2) throw new CommandFailure("refused", "UNSUPPORTED", "the installed unit requires its durable two-token CLI entry; no transient loader was substituted");
      assertPrivateSystemdGeneration(receipt.privateHome, receipt.seededGeneration, cli[1]!);
    } else {
      if (terminal) return { instance: selected, unit, operation, attemptId: null, reseed: null, noOp: true as const };
      if (!live || native.mainProcessAttribution !== "service-process" && native.mainProcessAttribution !== "launcher" || !["starting", "running"].includes(value.state)) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "the original process and active native unit could not be attributed together; no unit stop was submitted");
    }
    const now = new Date().toISOString();
    const initial: ServiceUnitAction = { schemaVersion: 1, attemptId: randomUUID(), space, definition: definition.name, definitionRevision: definition.record.revision,
      instanceId: id, machine: host.machine, uid: host.uid, unit, unitPath, unitSha256, operation, position: "planned", createdAt: now, updatedAt: now };
    definitionHold.check(); instanceHold.check();
    if (operation === "stop") assertNativeStopCurrent(selected, priorInvocation);
    action = beginServiceUnitAction(initial);
  } finally { instanceHold?.release(); definitionHold.release(); }
  if (!action) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the native service action has no confirmed retained attempt");
  let startFailed = false;
  let settled: ServiceInstanceSnapshot | undefined;
  try {
    try { assertSystemdSource(unitPath!, unitSha256!); }
    catch { throw new CommandFailure("partial", "OPERATION_PARTIAL", "the owned unit source changed before native action submission; its planned attempt was retained without a user-manager request"); }
    action = advanceServiceUnitAction(action, "submitted");
    let submitted = true;
    try { submitSystemdUnitControl(operation, unit!); }
    catch (error) { if (operation === "stop") throw error; submitted = false; }
    if (operation === "start") {
      const deadline = Date.now() + definition.record.value.readiness.timeoutMs;
      let readinessFailed = false;
      do {
        const current = instances.read(id), projected = current && instanceProjection(current);
        const main: Parameters<typeof systemdServiceExit>[2] = {};
        const native = current && observeRecordedSupervisor(current.record.value, projected!.supervisorRecord, main);
        if (current && native && exactSystemdUnit(native) && native.invocationId && native.invocationId !== priorInvocation) {
          const value = current.record.value;
          const bound = value.launchRequestId === action.record.value.attemptId && native.invocationId === value.supervisorInvocationId;
          const exit = bound ? systemdServiceExit(value, native, main)?.exit : undefined;
          if (exit) {
            const saved = instances.commit(id, current, { ...value, exit, state: "failed", readiness: "not-checked", updatedAt: native.observedAt });
            settled = instances.read(id);
            if (!settled || saved?.revision !== settled.record.revision) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the exited instance did not confirm its terminal local revision");
            startFailed = true;
            break;
          }
          if (submitted && !readinessFailed && bound && value.state === "starting" && projected!.observedProcess === "running" && native.activeState === "active" && native.mainProcessAttribution === "service-process" && nativeEntryReplaced(value.process!.pid, id)) {
            try {
              const ready = await serviceReadiness(current, definition.record.value);
              if (observeServiceProcess(ready.record.value) === "running") { settled = ready; break; }
              readinessFailed = true;
            }
            catch (error) {
              if (!isCommandFailure(error) || error.outcome !== "failed" || observeServiceProcess(current.record.value) === "running") throw error;
              readinessFailed = true;
            }
          }
        }
        await delay(100);
      } while (Date.now() < deadline);
      if (!settled) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the native start returned but the unit's original process and declared readiness were not attributed before the deadline");
    } else {
      const current = instances.read(id);
      if (!current || current.record.revision !== selected.record.revision || current.hash !== selected.hash || !["gone", "previous-boot", "foreign-pid"].includes(observeServiceProcess(current.record.value))) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the native stop returned without a confirmed exit of the original instance");
      const native = observeRecordedSupervisor(current.record.value, instanceProjection(current).supervisorRecord);
      if (native.state !== "observed" || native.activeState !== "inactive" || native.mainPid !== null || native.unitFileState !== "enabled" || native.daemonReloadRequired || native.dropInsReported) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the native stop returned without a confirmed inactive unchanged unit");
      const saved = instances.commit(id, current, { ...current.record.value, state: "stopped", readiness: "not-checked", updatedAt: new Date().toISOString() });
      settled = instances.read(id);
      if (!saved || !settled || settled.record.revision !== saved.revision) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the stopped instance did not confirm its terminal local revision");
    }
    action = advanceServiceUnitAction(action, "acknowledged");
    serviceUnitActionStore(space).commit(id, action, undefined);
    if (serviceUnitActionFor(space, id)) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the native action's retained intent did not confirm settlement");
  } catch (error) {
    if (action.record.value.position === "submitted") {
      try { action = advanceServiceUnitAction(action, "unknown"); }
      catch { /* An uncertain transition cannot authorize a replacement request. */ }
    }
    const unknown = !isCommandFailure(error) || error.outcome === "unknown" || action.record.value.position !== "planned";
    throw new CommandFailure(unknown ? "unknown" : "partial", unknown ? "OPERATION_UNKNOWN" : "OPERATION_PARTIAL", `the native service ${operation} did not settle; its original attempt was retained and the unit action was not retried`, { target: { space, definition: definition.name, instanceId: id, unit: unit!, attemptId: action.record.value.attemptId, position: action.record.value.position }, ...(reseed && !reseed.noOp ? { changed: [{ kind: "private-store-reseed", instanceId: id, generation: reseed.generation, attemptId: reseed.attemptId }] } : {}), remedy: "inspect the exact saved unit, instance and retained native action before reconciliation" });
  }
  if (startFailed) throw new CommandFailure("failed", "OPERATION_FAILED", "the owned service process exited before readiness was established", { target: { instanceId: id, requestId: settled!.record.value.requestId }, changed: [instanceProjection(settled!)] });
  return { instance: settled!, unit: unit!, operation, attemptId: action.record.value.attemptId, reseed, noOp: false as const };
}
