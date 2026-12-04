import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AUTH_PROVIDER_NAME, disconnectOwnedServiceEndpoint, IdpSessionRejectedError, loadIdpSession, normalizeIdpUrl, signedInMachineAccounts, withIdpSessionDir } from "@cotal-ai/auth";
import { remoteManagerClient } from "@cotal-ai/manager";
import { CommandFailure, findMesh, isMeshRegistryError, spaceSegment, userAuthStateDir } from "@cotal-ai/workspace";
import { readAccountComputerId } from "./account-identity.js";
import { clearUninstalledAccountSpace, readSavedSpaces } from "./account-reconcile.js";
import { writeAccountSpaceIntent } from "./account-retry.js";
import { readDaemonServiceIdentity } from "./connect.js";
import { checkDir } from "./endpoint.js";
import { readManagerCleanup } from "./manager-cleanup.js";
import { daemonManagerRoot } from "./manager-root.js";
import { createHostedManagers, daemonManagerIntentFile } from "./manager.js";
import { daemonRecordSpaces, removeServiceRecords, serviceRecords } from "./service-records.js";

type Recovery = "pending" | "restoreRegistration" | "signIn" | "restoreLocalRecords" | "managerUnconfirmed" | "localFailures";
class SpaceRemovalBlocked extends Error {
  constructor(readonly recovery: Recovery) { super(recovery); }
}

/** Both the daemon and its retained Manager units must be down under lifetime exclusion. */
export async function disconnectUninstalledSpaces(home: string, daemonHome?: string): Promise<string[]> {
  const recordSpaces = daemonRecordSpaces(home);
  const accountFile = join(home, "daemon", "account-spaces.json");
  const accountStat = lstatSync(accountFile, { throwIfNoEntry: false });
  if (accountStat && !accountStat.isFile()) throw new Error("the saved space bindings are not a regular file");
  const saved = readSavedSpaces(accountFile).spaces;
  const spaces = [...new Set([...recordSpaces, ...Object.keys(saved)])].sort();
  if (!spaces.length) return [];
  const managers = createHostedManagers(home, undefined, daemonHome);
  const failures: Record<Recovery, string[]> = { pending: [], restoreRegistration: [], signIn: [], restoreLocalRecords: [], managerUnconfirmed: [], localFailures: [] };
  const removed: string[] = [];
  try {
    await withIdpSessionDir(home, async () => {
      for (const space of spaces) {
        const dir = join(home, "daemon", spaceSegment(space));
        let records: string[];
        try {
          if (lstatSync(dir, { throwIfNoEntry: false })) checkDir(dir);
          records = serviceRecords(dir);
        } catch { failures.localFailures.push(space); continue; }
        const row = Object.hasOwn(saved, space) ? saved[space] : undefined;
        try { await disconnectSpace(home, space, managers, records, row); }
        catch (error) {
          failures[removalRecovery(error)].push(space);
          continue;
        }
        try {
          rmSync(daemonManagerIntentFile(space, home), { force: true });
          rmSync(join(dir, "manager-refusal.json"), { force: true });
          removed.push(...removeServiceRecords(home, space));
          if (row) clearUninstalledAccountSpace(accountFile, space, row);
        } catch { failures.localFailures.push(space); }
      }
    });
  } finally { await managers.close(); }
  if (Object.values(failures).some(spaces => spaces.length)) throw incompleteRemoval(failures);
  return removed;
}

function removalRecovery(error: unknown): Recovery {
  if (error instanceof SpaceRemovalBlocked) return error.recovery;
  if (isMeshRegistryError(error)) return "restoreRegistration";
  const code = (error as { code?: string } | null)?.code;
  if (error instanceof IdpSessionRejectedError || code === "signed-out" || code === "session-rejected") return "signIn";
  return "pending";
}

function incompleteRemoval(failures: Record<Recovery, string[]>): CommandFailure {
  const { pending, restoreRegistration, signIn, restoreLocalRecords, managerUnconfirmed, localFailures } = failures;
  const names = (spaces: string[]) => spaces.map(space => JSON.stringify(space.replace(/[\x7f-\x9f]/g, "\ufffd"))).join(", ");
  const message = ["The background service stopped.",
    pending.length && `Could not confirm disconnection from: ${names(pending)}. Check those spaces under Computers in the dashboard and remove this computer there if it is still listed. Restore access to the original space authority before retrying. If it is permanently unavailable, a retry cannot confirm its removal.`,
    restoreRegistration.length && `Restore the original space registration for: ${names(restoreRegistration)}. Use its original discovery URL or a backup. Changing Computers in the dashboard does not restore it. If you cannot restore it, uninstall cannot verify the disconnection.`,
    signIn.length && `Sign in again with the original account for: ${names(signIn)}. Use the same daemon home as this removal.`,
    restoreLocalRecords.length && `Restore this computer's original local records for: ${names(restoreLocalRecords)}.`,
    managerUnconfirmed.length && `Manager registration removal is unconfirmed for: ${names(managerUnconfirmed)}. Uninstall will not repeat an unconfirmed Manager removal. Check Computers in the dashboard and contact the space operator to reconcile the registration.`,
    localFailures.length && `Could not finish removing local service records for: ${names(localFailures)}. Check their type and permissions.`,
    "The installation receipt was kept. Restore the required access and records before retrying removal.",
  ].filter(Boolean).join(" ");
  return new CommandFailure("partial", "OPERATION_PARTIAL", message,
    { native: { code: "UNINSTALL_CLEANUP_INCOMPLETE", detail: failures } });
}

async function disconnectSpace(home: string, space: string, managers: ReturnType<typeof createHostedManagers>, records: readonly string[], saved?: { owner: string; id: string }): Promise<void> {
  let hasManager: boolean;
  try {
    hasManager = readManagerCleanup(home, space) !== undefined || remoteManagerClient.loadRemoteManagerInstanceId(daemonManagerRoot(space, home), space) !== undefined;
  } catch { throw new SpaceRemovalBlocked("restoreLocalRecords"); }
  const hasService = records.some(name => name !== "service-identity.json");
  if (!hasManager && !hasService && !saved) return;
  const entry = findMesh(space);
  if (saved && entry?.catalogOwner && (entry.catalogOwner !== saved.owner || entry.catalogId !== saved.id)) throw new SpaceRemovalBlocked("restoreRegistration");
  if (!saved && !!entry?.catalogOwner !== !!entry?.catalogId) throw new SpaceRemovalBlocked("restoreRegistration");
  const binding = saved ?? (entry?.catalogOwner && entry.catalogId ? { owner: entry.catalogOwner, id: entry.catalogId } : undefined);
  if (binding) await disconnectAccountSpace(home, binding, entry?.userAuth?.idp.url);
  if (hasManager) {
    try { await managers.disconnect(space, { account: true }); }
    catch (error) {
      if (readManagerCleanup(home, space)?.phase === "unknown") throw new SpaceRemovalBlocked("managerUnconfirmed");
      if (entry?.mode !== "user" || !entry.userAuth) throw new SpaceRemovalBlocked("restoreRegistration");
      if (!loadIdpSession(home, entry.userAuth.idp.url)) throw new SpaceRemovalBlocked("signIn");
      throw error;
    }
  }
  if (!hasService) return;
  if (entry?.mode !== "user" || entry.userAuth?.provider !== AUTH_PROVIDER_NAME) throw new SpaceRemovalBlocked("restoreRegistration");
  let identity: ReturnType<typeof readDaemonServiceIdentity>;
  try { identity = readDaemonServiceIdentity(space, home); }
  catch { throw new SpaceRemovalBlocked("restoreLocalRecords"); }
  await disconnectOwnedServiceEndpoint({
    ...identity, dir: userAuthStateDir(entry.root, space, { readOnly: true }), sessionDir: home,
    hasConnectionRecords: records.includes("service-connect.json") || records.includes("service-store"),
  });
}

async function disconnectAccountSpace(home: string, { owner, id: spaceId }: { owner: string; id: string }, idpUrl?: string): Promise<void> {
  const pinnedIdp = idpUrl === undefined ? undefined : normalizeIdpUrl(idpUrl);
  const account = signedInMachineAccounts(home).find(account => account.ownerKey === owner && (pinnedIdp === undefined || account.idpUrl === pinnedIdp));
  if (!account) throw new SpaceRemovalBlocked("signIn");
  let machineId: string | undefined;
  try { machineId = readAccountComputerId(home, account); }
  catch { throw new SpaceRemovalBlocked("restoreLocalRecords"); }
  if (!machineId) throw new SpaceRemovalBlocked("restoreLocalRecords");
  await writeAccountSpaceIntent(home, account, machineId, spaceId, false, AbortSignal.timeout(30_000));
}
