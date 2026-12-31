import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { CommandFailure, connectorSetKey, homeCotalDir, inspectLock, isCommandFailure } from "@cotal-ai/workspace";
import { seedGeneration } from "../seed/paths.js";
import { selfArgv } from "./self-exec.js";
import { serviceDefinitionStore, type ServiceDefinitionSnapshot } from "./service-definitions.js";
import { serviceInstallIntentFor } from "./service-install-intent.js";
import { instanceProjection, processServiceHost, serviceInstanceStore, type ServiceInstanceSnapshot } from "./service-instances.js";
import { assertPrivateSystemdGeneration, seedPrivateSystemdStore, systemdUnitEntry } from "./service-private-seed.js";
import { fingerprintPrivateSystemdTree, inspectPrivateSystemdTree } from "./service-private-tree.js";
import { assertSystemdSource } from "./service-systemd-files.js";
import { assertSystemdInstallState, observeRecordedSupervisor, settledSystemdUnit, submitSystemdUnitRegistration, systemdServiceExit } from "./service-systemd.js";
import { renderSystemdServiceEnvironment, renderSystemdServiceUnit } from "./service-systemd-unit.js";
import type { ServiceSupervisorRecord } from "./service-supervision.js";
import { serviceSupervisorStore } from "./service-supervision.js";
import { advanceServiceUnitAction, beginServiceUnitAction, serviceUnitActionFor, serviceUnitActionStore, type ServiceUnitAction } from "./service-unit-action.js";
import { serviceUninstallIntentFor } from "./service-uninstall-intent.js";

const RETAINED = "a native unit attempt is retained; private seeding was not retried";

/** The writer locks a connector seed takes inside each set of the private home. */
const SEED_LOCKS = [".connector-write.lock", ".connector-pin.lock", "cotal*/.extensions.lock", "cotal*/.extensions.lock.update", "cotal*/seed/reconcile.lock"];

/** Whether any seed writer lock in the private home still has a live owner. A live pid without a start token, or one
 *  whose start still matches, reads active; only an absent or stale lock reads free. */
function seedWriterActive(privateHome: string): boolean {
  const installs = join(privateHome, "config", "cotal", "installs");
  const list = (dir: string) => { try { return readdirSync(dir); } catch { return []; } };
  // Only key and set directories hold locks. The sets folder also holds the lineage and size records, and a lock path
  // under a file reads as an error, not as absent.
  const keys = list(installs).filter(name => /^[0-9a-f]{64}$/.test(name));
  for (const key of keys) for (const set of list(join(installs, key, "sets")).filter(name => /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(name))) {
    const at = join(installs, key, "sets", set);
    const roots = list(at).filter(name => /^cotal(?:-[a-f0-9]{16})?$/.test(name));
    for (const lock of SEED_LOCKS) {
      const paths = lock.startsWith("cotal*/") ? roots.map(root => join(at, root, lock.slice(7))) : [join(at, lock)];
      if (paths.some(path => inspectLock(path).state === "active")) return true;
    }
  }
  return false;
}

/** The retained action of one instance, when it is a reseed this CLI may finish: the product's own reseed, settled as
 *  unknown after its seed call returned, for this exact unit and receipt, targeting the generation this CLI runs, with no
 *  live seed writer in the store. Undefined for any other retained action, or none. */
export function recoverableReseed(space: string, id: string, definition: ServiceDefinitionSnapshot) {
  const retained = serviceUnitActionFor(space, id), receipt = serviceSupervisorStore(space).read(id)?.record.value;
  if (!retained || !receipt) return undefined;
  const action = retained.record.value, generation = seedGeneration();
  const exact = action.operation === "reseed" && action.position === "unknown" && action.targetGeneration === generation && receipt.seededGeneration !== generation &&
    action.definition === definition.name && action.definitionRevision === definition.record.revision && action.definitionRevision === receipt.definitionRevision &&
    action.instanceId === id && action.machine === receipt.machine && action.uid === receipt.uid && action.unit === receipt.unit &&
    action.unitPath === receipt.unitPath && action.unitSha256 === receipt.unitSha256;
  return exact && !seedWriterActive(receipt.privateHome) ? retained : undefined;
}

/** Point the unit at the entry its new seed was made for, so the unit's own program is the generation the receipt is
 *  about to record. The file is replaced only while it still holds the receipt's bytes; after the reload the manager's
 *  state and then the file's new bytes are each asserted again. Returns the unit digest the receipt records. Runs inside
 *  the retained reseed action, so a failure leaves that action unknown. */
function pointUnitAtSeed(definition: ServiceDefinitionSnapshot, selected: ServiceInstanceSnapshot, receipt: ServiceSupervisorRecord): string {
  const launch = definition.record.value.launch;
  if (launch.type !== "process") throw new Error("the unit runs no direct process");
  const unit = renderSystemdServiceUnit({ space: definition.record.value.space, definition: definition.name, instanceId: selected.name, controlHome: homeCotalDir(),
    workingDirectory: launch.cwd, environmentFile: join(receipt.privateHome, "environment"), cli: systemdUnitEntry().cli });
  if (unit.unit !== receipt.unit) throw new Error("the rendered unit is another unit");
  if (unit.sha256 === receipt.unitSha256) return receipt.unitSha256;
  assertSystemdSource(receipt.unitPath, receipt.unitSha256);
  writeSecretFileAtomic(receipt.unitPath, unit.bytes);
  assertSystemdSource(receipt.unitPath, unit.sha256);
  submitSystemdUnitRegistration("reload", receipt.unit);
  assertSystemdInstallState(selected.record.value, receipt.unit, receipt.unitPath, "enabled");
  // The install-state read passes the file observation as a literal, so the new bytes are read again on their own.
  assertSystemdSource(receipt.unitPath, unit.sha256);
  return unit.sha256;
}

/** Finish a retained reseed of this CLI's generation: the seed runs again, with its own crash recovery, under the same
 *  markers and locks as any seed; its settled stamp is then read again from scratch, the store fingerprinted under its
 *  bounds, the receipt advanced by compare-and-set, and the action removed from its exact unknown revision. Anything
 *  that does not hold leaves the action and the store as they are. */
function finishReseed(definition: ServiceDefinitionSnapshot, selected: ServiceInstanceSnapshot, store: ReturnType<typeof serviceSupervisorStore>, saved: NonNullable<ReturnType<ReturnType<typeof serviceSupervisorStore>["read"]>>,
  retained: NonNullable<ReturnType<typeof serviceUnitActionFor>>, generation: string, definitionHold: { check(): void }, instanceHold: { check(): void }) {
  const space = definition.record.value.space, id = selected.name;
  const receipt = saved.record.value;
  try {
    definitionHold.check(); instanceHold.check();
    if (seedPrivateSystemdStore(receipt.privateHome, homeCotalDir(), receipt.searchPath!) !== generation) throw new Error("generation changed");
    assertPrivateSystemdGeneration(receipt.privateHome, generation, systemdUnitEntry().loaded);
    const privateTreeSha256 = fingerprintPrivateSystemdTree(receipt.privateHome);
    const unitSha256 = pointUnitAtSeed(definition, selected, receipt);
    const committed = store.commit(id, saved, { ...receipt, privateTreeSha256, unitSha256, seededGeneration: generation });
    const verified = store.read(id);
    if (!committed || !verified || verified.record.revision !== committed.revision) throw new Error("receipt did not confirm");
    serviceUnitActionStore(space).commit(id, retained, undefined);
    if (serviceUnitActionFor(space, id)) throw new Error("action did not confirm removal");
    return { instanceId: id, generation, noOp: false as const, attemptId: retained.record.value.attemptId };
  } catch (error) {
    throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the private service reseed did not settle; its exact attempt and store were retained without retry", { target: { space, instanceId: id, unit: receipt.unit, attemptId: retained.record.value.attemptId, position: "unknown" }, ...(isCommandFailure(error) && error.native ? { native: error.native } : {}), remedy: "inspect the private seed markers and retained native action before starting this unit" });
  }
}

/** Upgrade one installed private extension store while its exact user unit is inactive. The
 *  submitted action survives a partial seed and blocks unit entry until explicitly reconciled. */
export function reseedSystemdService(definition: ServiceDefinitionSnapshot, selected: ServiceInstanceSnapshot) {
  const space = definition.record.value.space, id = selected.name;
  const definitions = serviceDefinitionStore(space), instances = serviceInstanceStore(space);
  const definitionHold = definitions.pin(definition);
  let instanceHold: ReturnType<typeof instances.pin> | undefined;
  try {
    instanceHold = instances.pin(selected);
    if (serviceInstallIntentFor(space, id) || serviceUninstallIntentFor(space, id)) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", RETAINED);
    const store = serviceSupervisorStore(space), saved = store.read(id), receipt = saved?.record.value;
    const host = processServiceHost(), currentGeneration = seedGeneration();
    const recovering = recoverableReseed(space, id, definition);
    if (serviceUnitActionFor(space, id) && !recovering) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", RETAINED);
    if (!saved || !receipt || receipt.mechanism !== "systemd-user" || receipt.instanceId !== id || receipt.definition !== definition.name || receipt.definitionRevision !== definition.record.revision || receipt.machine !== host.machine || receipt.uid !== host.uid || selected.record.value.host.machine !== host.machine || selected.record.value.host.uid !== host.uid || !receipt.environmentSha256 || !receipt.searchPath || !receipt.privateTreeSha256) throw new CommandFailure("refused", "CONFLICT", "this stopped unit has no complete same-host private seed provenance for an exact reseed");
    let cli: string[];
    try { cli = selfArgv(); }
    catch { throw new CommandFailure("refused", "UNSUPPORTED", "the current command is not a durable Cotal unit executable"); }
    if (cli.length !== 2) throw new CommandFailure("refused", "UNSUPPORTED", "the owned unit requires a durable two-token Cotal executable");
    const environmentFile = join(receipt.privateHome, "environment");
    const environment = renderSystemdServiceEnvironment({ controlHome: homeCotalDir(), configHome: join(receipt.privateHome, "config"), searchPath: receipt.searchPath });
    if (environment.sha256 !== receipt.environmentSha256) throw new CommandFailure("refused", "CONFLICT", "the current controller home cannot reproduce the unit's retained private environment");
    try { assertSystemdSource(receipt.unitPath, receipt.unitSha256); assertSystemdSource(environmentFile, receipt.environmentSha256, true); }
    catch { throw new CommandFailure("refused", "CONFLICT", "the exact unit or private environment differs from its recorded source; no seed was submitted"); }
    const row = instanceProjection(selected), main = {};
    const native = observeRecordedSupervisor(selected.record.value, row.supervisorRecord, main);
    if (!settledSystemdUnit(selected.record.value, native, systemdServiceExit(selected.record.value, native, main))) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "the exact owned unit is not stopped, loaded and unchanged; private seeding did not begin");
    let priorTree: ReturnType<typeof inspectPrivateSystemdTree>;
    // A recovery names the set it finishes from its own action and the entry the seed runs on, so that set alone may
    // exceed its bound here; the fingerprint after the seed holds it to every bound again.
    const finishing = recovering && { key: connectorSetKey(systemdUnitEntry().cli[1]), version: recovering.record.value.targetGeneration! };
    try { priorTree = inspectPrivateSystemdTree(receipt.privateHome, finishing || undefined); }
    catch { throw new CommandFailure("refused", "CONFLICT", "the private store cannot be read as unchanged owned content; no reseed was submitted"); }
    // A recovered reseed's store holds its partial seed, so only a store that never began a reseed must equal its receipt.
    if (!recovering && priorTree.sha256 !== receipt.privateTreeSha256) throw new CommandFailure("refused", "CONFLICT", "the private store changed since its last receipt; it was not overwritten by an automatic reseed");
    if (recovering) return finishReseed(definition, selected, store, saved, recovering, currentGeneration, definitionHold, instanceHold);
    if (receipt.seededGeneration === currentGeneration) {
      assertPrivateSystemdGeneration(receipt.privateHome, currentGeneration, cli[1]!);
      return { instanceId: id, generation: currentGeneration, noOp: true as const };
    }
    // A new connector set is about as large as the largest present, so a store that could not take one more of that size
    // is refused here, before an action exists, rather than after a seed it could not hold.
    if (!priorTree.roomForLargestSet) throw new CommandFailure("refused", "CONFLICT", "the private store cannot be read as unchanged owned content; no reseed was submitted");
    const now = new Date().toISOString();
    const initial: ServiceUnitAction = { schemaVersion: 1, attemptId: randomUUID(), space, definition: definition.name, definitionRevision: definition.record.revision,
      instanceId: id, machine: host.machine, uid: host.uid, unit: receipt.unit, unitPath: receipt.unitPath, unitSha256: receipt.unitSha256,
      operation: "reseed", targetGeneration: currentGeneration, position: "planned", createdAt: now, updatedAt: now };
    definitionHold.check(); instanceHold.check();
    let action = beginServiceUnitAction(initial);
    try {
      action = advanceServiceUnitAction(action, "submitted");
      if (seedPrivateSystemdStore(receipt.privateHome, homeCotalDir(), receipt.searchPath) !== currentGeneration) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the private seed's executable generation changed during the attempt");
      const privateTreeSha256 = fingerprintPrivateSystemdTree(receipt.privateHome);
      const unitSha256 = pointUnitAtSeed(definition, selected, receipt);
      const next = { ...receipt, privateTreeSha256, unitSha256, seededGeneration: currentGeneration, installedAt: receipt.installedAt };
      const committed = store.commit(id, saved, next);
      const verified = store.read(id);
      if (!committed || !verified || verified.record.revision !== committed.revision) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the reseeded private store's supervisor revision did not confirm publication");
      action = advanceServiceUnitAction(action, "acknowledged");
      serviceUnitActionStore(space).commit(id, action, undefined);
      if (serviceUnitActionFor(space, id)) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the retained private seed action did not confirm settlement");
      return { instanceId: id, generation: currentGeneration, noOp: false as const, attemptId: initial.attemptId };
    } catch (error) {
      if (action.record.value.position === "submitted") {
        try { action = advanceServiceUnitAction(action, "unknown"); }
        catch { /* An unconfirmed seed or receipt is not automatically retried. */ }
      }
      throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the private service reseed did not settle; its exact attempt and store were retained without retry", { target: { space, instanceId: id, unit: receipt.unit, attemptId: initial.attemptId, position: action.record.value.position }, ...(isCommandFailure(error) && error.native ? { native: error.native } : {}), remedy: "inspect the private seed markers and retained native action before starting this unit" });
    }
  } finally { instanceHold?.release(); definitionHold.release(); }
}
