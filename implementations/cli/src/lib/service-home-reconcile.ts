import { readdirSync } from "node:fs";
import { CommandFailure, isCommandFailure, spaceKey } from "@cotal-ai/workspace";
import { seedGeneration } from "../seed/paths.js";
import { serviceDefinitionStore } from "./service-definitions.js";
import { serviceInstallIntentFor } from "./service-install-intent.js";
import { instanceProjection, localServiceRecordSpaces, processServiceHost, serviceInstanceStore } from "./service-instances.js";
import { observeRecordedSupervisor, settledSystemdUnit, systemdServiceExit } from "./service-systemd.js";
import { reseedSystemdService } from "./service-systemd-reseed.js";
import { serviceSupervisorStore } from "./service-supervision.js";
import { serviceUninstallIntentFor } from "./service-uninstall-intent.js";
import { serviceUnitActionFor } from "./service-unit-action.js";

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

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
    let files: string[];
    try { files = supervisorFiles(space); }
    catch (error) { report(error); continue; }
    // One receipt at a time, so an unreadable one never hides the homes after it.
    for (const file of files) {
      try { reconcileHome(space, receiptName(file)); }
      catch (error) { report(error); }
    }
  }
}

function supervisorFiles(space: string): string[] {
  const dir = serviceSupervisorStore(space).directory();
  return dir ? readdirSync(dir).filter((file) => !file.startsWith(".") && file.endsWith(".json")).sort() : [];
}

function receiptName(file: string): string {
  const key = file.slice(0, -".json".length), name = Buffer.from(key, "hex").toString("utf8");
  if (!NAME.test(name) || spaceKey(name) !== key) throw new CommandFailure("refused", "SCHEMA_INVALID", "the local-record directory contains an invalid record name; it was not silently omitted");
  return name;
}

function reconcileHome(space: string, name: string): void {
  const receipt = serviceSupervisorStore(space).read(name)?.record.value;
  if (!receipt) return;
  const host = processServiceHost(), id = receipt.instanceId;
  if (receipt.mechanism !== "systemd-user" || receipt.machine !== host.machine || receipt.uid !== host.uid || receipt.seededGeneration === seedGeneration()) return;
  const selected = serviceInstanceStore(space).read(id);
  const definition = serviceDefinitionStore(space).read(receipt.definition);
  if (!selected) throw new CommandFailure("refused", "CONFLICT", "a supervisor receipt names an instance with no record", { target: { space, instanceId: id } });
  if (!definition) throw new CommandFailure("refused", "CONFLICT", "the unit's instance and definition revision no longer agree", { target: { space, instanceId: id, definition: receipt.definition } });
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
