import { isCommandFailure } from "@cotal-ai/workspace";
import { seedGeneration } from "../seed/paths.js";
import { serviceDefinitionStore } from "./service-definitions.js";
import { serviceInstallIntentFor } from "./service-install-intent.js";
import { instanceProjection, localServiceRecordSpaces, processServiceHost, serviceInstanceStore } from "./service-instances.js";
import { observeRecordedSupervisor, settledSystemdUnit, systemdServiceExit } from "./service-systemd.js";
import { reseedSystemdService } from "./service-systemd-reseed.js";
import { serviceSupervisorStore, type ServiceSupervisorRecord } from "./service-supervision.js";
import { serviceUninstallIntentFor } from "./service-uninstall-intent.js";
import { serviceUnitActionFor } from "./service-unit-action.js";

/** Bring each recorded systemd-user service home on this host to this executable's generation
 *  through the one guarded writer, `reseedSystemdService`. A home whose unit is not proved stopped
 *  is left as it is: a running unit keeps the set it started with, and its own start refuses a stale
 *  store. Every home that was refused is passed to `report`; nothing here fails the caller. */
export function reconcileServiceHomes(report: (error: unknown) => void): void {
  if (process.platform !== "linux") return;
  let spaces: string[];
  try { spaces = localServiceRecordSpaces(); }
  catch (error) { report(error); return; }
  for (const space of spaces) {
    let receipts: ServiceSupervisorRecord[];
    try { receipts = serviceSupervisorStore(space).list().map((row) => row.record.value); }
    catch (error) { report(error); continue; }
    for (const receipt of receipts) {
      try { reconcileHome(space, receipt); }
      catch (error) { report(error); }
    }
  }
}

function reconcileHome(space: string, receipt: ServiceSupervisorRecord): void {
  const host = processServiceHost(), id = receipt.instanceId;
  if (receipt.mechanism !== "systemd-user" || receipt.machine !== host.machine || receipt.uid !== host.uid || receipt.seededGeneration === seedGeneration()) return;
  const selected = serviceInstanceStore(space).read(id);
  const definition = serviceDefinitionStore(space).read(receipt.definition);
  if (!selected || !definition) return;
  if (serviceInstallIntentFor(space, id) || serviceUninstallIntentFor(space, id) || serviceUnitActionFor(space, id)) return;
  const main = {};
  const native = observeRecordedSupervisor(selected.record.value, instanceProjection(selected).supervisorRecord, main);
  if (!settledSystemdUnit(selected.record.value, native, systemdServiceExit(selected.record.value, native, main))) return;
  try { reseedSystemdService(definition, selected); }
  catch (error) {
    // The unit started between the observation above and the writer's own: it keeps its set.
    if (isCommandFailure(error) && error.outcome === "refused" && error.code === "LIFECYCLE_BLOCKED") return;
    throw error;
  }
}
