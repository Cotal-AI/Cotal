import { dirname, join } from "node:path";
import { claimGlobalNpmUpdateLock, claimUpdateClosureAccess, deferredUpdateActivation, homeCotalDir, isWorkflowUpdateWait, recordUpdateActivation } from "@cotal-ai/workspace";
import { observeExecutionVersion } from "../cotal.js";
import { queryDaemon } from "./client.js";
import { daemonPaths } from "./endpoint.js";
import { repairMovesFrom } from "./installation-version.js";
import { daemonServeArgv, installationOwner, installedDaemonIdentity, preflightInstalledDaemon } from "./install.js";
import { withStartupReceiptForUpdate } from "./startup-recovery.js";
import { observeUpdateDaemon, sameUpdateDaemon, type UpdateDaemonLifetime } from "./update-lifetime.js";

type ServiceOwner = { kind: "unrecorded" } | { kind: "app" | "cli"; entry: string; receipt: string };

async function readServiceOwner(): Promise<ServiceOwner | undefined> {
  const paths = { state: join(homeCotalDir(), "daemon") };
  const argv = daemonServeArgv(undefined);
  let recorded: boolean | undefined;
  await withStartupReceiptForUpdate(paths, () => {
    recorded = preflightInstalledDaemon(paths, undefined, argv);
    return recorded;
  });
  if (recorded === undefined) return undefined;
  if (!recorded) return { kind: "unrecorded" };
  const identity = installedDaemonIdentity(paths, undefined, argv);
  return identity.same ? undefined : { ...installationOwner(identity.installedEntry), entry: identity.installedEntry, receipt: identity.receiptKey };
}

function sameServiceOwner(before: ServiceOwner, after: ServiceOwner | undefined): boolean {
  return before.kind === "unrecorded" ? after?.kind === "unrecorded" : after !== undefined && after.kind === before.kind
    && after.entry === before.entry && after.receipt === before.receipt;
}

export function updateServiceOwnerLines(owner: { kind: "unrecorded" } | { kind: "app" | "cli"; entry: string }, version: string, runningVersion: string | undefined, first: boolean, platform: NodeJS.Platform, movable = false): string[] {
  const running = runningVersion === undefined ? "" : ` (${runningVersion})`;
  const heading = first ? `Updated this command-line copy of Cotal to ${version}.` : `This command-line copy of Cotal is already the newest, ${version}.`;
  const unchanged = "This update did not start, stop or change it, and its agents keep running.";
  if (owner.kind === "unrecorded") {
    return [heading, `A background service is running on this computer${running}, and Cotal has no record of which copy started it. ${first ? unchanged : "This command does not change it."}`];
  }
  const name = owner.kind === "app" ? "the Cotal desktop app" : "another command-line copy of Cotal";
  const remedy = runningVersion === version || owner.kind === "app" && platform === "linux" ? ""
    : owner.kind === "app" ? "To update the service, update the desktop app." : movable ? "To run it from this copy, use `cotal daemon repair`." : "To update the service, update that copy.";
  const service = `The background service on this computer${running} belongs to ${name} (${owner.entry})`;
  return first ? [heading, `${service}. ${unchanged}`, ...(remedy ? [remedy] : [])]
    : [heading, `${service} and is not changed by this command.${remedy ? ` ${remedy}` : ""}`];
}

/** Close an informational update record only while the same running service still has independent custody. */
export async function reportIndependentUpdateService(entry: string, version: string, firstDaemon?: UpdateDaemonLifetime): Promise<boolean> {
  const install = dirname(dirname(entry));
  let releaseGlobal: (() => void) | undefined;
  try {
    releaseGlobal = claimGlobalNpmUpdateLock(dirname(install), { waitMs: 10 * 60_000, renew: true });
    if (observeExecutionVersion(install) !== version || isWorkflowUpdateWait(deferredUpdateActivation(entry, version))) return false;
    const daemon = await observeUpdateDaemon();
    if (!daemon || firstDaemon && !sameUpdateDaemon(firstDaemon, daemon)) return false;
    const owner = await readServiceOwner();
    if (!owner) return false;
    const status = await queryDaemon({ paths: daemonPaths() }).catch(() => undefined);
    const releaseClosure = claimUpdateClosureAccess();
    try {
      if (observeExecutionVersion(install) !== version || !sameServiceOwner(owner, await readServiceOwner())
        || !sameUpdateDaemon(daemon, await observeUpdateDaemon())) return false;
      const pending = deferredUpdateActivation(entry, version);
      if (pending && isWorkflowUpdateWait(pending)) return false;
      if (pending) recordUpdateActivation(entry, version);
      const runningVersion = status?.ok && status.result.pid === daemon.pid && typeof status.result.version === "string" ? status.result.version : undefined;
      for (const line of updateServiceOwnerLines(owner, version, runningVersion, firstDaemon !== undefined, process.platform, owner.kind === "cli" && repairMovesFrom(owner.entry))) console.log(line);
      return true;
    } finally { releaseClosure(); }
  } catch { return false; }
  finally { releaseGlobal?.(); }
}
