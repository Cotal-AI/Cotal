import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AUTH_PROVIDER_NAME, disconnectOwnedServiceEndpoint, IdpSessionRejectedError, loadIdpSession, normalizeIdpUrl, signedInMachineAccounts, withIdpSessionDir } from "@cotal-ai/auth";
import { remoteManagerClient } from "@cotal-ai/manager";
import { CommandFailure, findMesh, isCommandFailure, isMeshRegistryError, spaceSegment, userAuthStateDir } from "@cotal-ai/workspace";
import { readAccountComputerId } from "./account-identity.js";
import { clearUninstalledAccountSpace, holdOfflineAccountWithdrawal, readSavedSpaces } from "./account-reconcile.js";
import { writeAccountSpaceIntent } from "./account-retry.js";
import { readDaemonServiceIdentity } from "./connect.js";
import { checkDir } from "./endpoint.js";
import { managerCleanupFile, readManagerCleanup } from "./manager-cleanup.js";
import { daemonManagerRoot } from "./manager-root.js";
import { createHostedManagers, daemonManagerIntentFile } from "./manager.js";
import { withdrawalFile } from "./manager-withdrawal.js";
import { daemonRecordSpaces, removeServiceRecords, serviceRecords } from "./service-records.js";

type Recovery = "pending" | "restoreRegistration" | "signIn" | "accountRefused" | "restoreLocalRecords" | "managerUnconfirmed" | "localFailures";
class SpaceRemovalBlocked extends Error {
  constructor(readonly recovery: Recovery) { super(recovery); }
}

/** Both the daemon and its retained Manager units must be down under lifetime exclusion. */
export async function disconnectUninstalledSpaces(home: string, daemonHome: string | undefined, localOnly: boolean): Promise<{ removedServiceRecords: string[]; unconfirmedSpaces: string[]; accountRecordsUnreadable: boolean }> {
  const recordSpaces = daemonRecordSpaces(home);
  const accountFile = join(home, "daemon", "account-spaces.json");
  const saved = readUninstallBindings(accountFile, localOnly);
  const accountRecordsUnreadable = saved === undefined;
  const spaces = [...new Set([...recordSpaces, ...Object.keys(saved ?? {})])].sort();
  if (!spaces.length) return { removedServiceRecords: [], unconfirmedSpaces: [], accountRecordsUnreadable };
  const managers = localOnly ? undefined : createHostedManagers(home, undefined, daemonHome);
  const failures: Record<Recovery, string[]> = { pending: [], restoreRegistration: [], signIn: [], accountRefused: [], restoreLocalRecords: [], managerUnconfirmed: [], localFailures: [] };
  const removedServiceRecords: string[] = [], unconfirmedSpaces: string[] = [];
  try {
    await withIdpSessionDir(home, async () => {
      for (const space of spaces) {
        const dir = join(home, "daemon", spaceSegment(space));
        let records: string[];
        try {
          if (lstatSync(dir, { throwIfNoEntry: false })) checkDir(dir);
          records = serviceRecords(dir);
        } catch { failures.localFailures.push(space); continue; }
        const row = saved && Object.hasOwn(saved, space) ? saved[space] : undefined;
        try {
          if (managers) await disconnectSpace(home, space, managers, records, row);
          else if (row || hasRemoteRecords(home, space, records)) unconfirmedSpaces.push(space);
        } catch (error) {
          failures[removalRecovery(error)].push(space);
          continue;
        }
        try {
          if (localOnly && row) holdOfflineAccountWithdrawal(home, space);
          rmSync(daemonManagerIntentFile(space, home), { force: true });
          rmSync(join(dir, "manager-refusal.json"), { force: true });
          removedServiceRecords.push(...removeServiceRecords(home, space));
          if (row && !localOnly) clearUninstalledAccountSpace(accountFile, space, row);
        } catch { failures.localFailures.push(space); }
      }
    });
  } finally { await managers?.close(); }
  if (Object.values(failures).some(spaces => spaces.length)) throw incompleteRemoval(failures, localOnly);
  return { removedServiceRecords, unconfirmedSpaces, accountRecordsUnreadable };
}

function hasRemoteRecords(home: string, space: string, records: readonly string[]): boolean {
  const intent = daemonManagerIntentFile(space, home);
  return records.some(name => name !== "service-identity.json")
    || [intent, withdrawalFile(intent), managerCleanupFile(home, space), daemonManagerRoot(space, home)]
      .some(path => lstatSync(path, { throwIfNoEntry: false }) !== undefined);
}

function readUninstallBindings(file: string, localOnly: boolean): ReturnType<typeof readSavedSpaces>["spaces"] | undefined {
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error("the saved space bindings are not a regular file");
    const { spaces } = readSavedSpaces(file);
    for (const space of Object.keys(spaces)) spaceSegment(space);
    return spaces;
  } catch (cause) {
    // Local-only removal need not trust or overwrite an unreadable account file to remove the unit.
    if (localOnly) return undefined;
    throw new CommandFailure("partial", "OPERATION_PARTIAL",
      "The background service stopped, but its saved account space records are damaged or unreadable. Restore the original account-spaces.json file or its permissions before retrying. The installation receipt was kept. Local-only removal keeps the unreadable file and leaves remote registrations unconfirmed.",
      { native: { code: "UNINSTALL_SPACE_RECORDS_UNREADABLE" }, cause });
  }
}

function removalRecovery(error: unknown): Recovery {
  if (error instanceof SpaceRemovalBlocked) return error.recovery;
  if (isMeshRegistryError(error)) return "restoreRegistration";
  if (isCommandFailure(error) && error.native?.code === "ACCOUNT_SPACE_INTENT_FORBIDDEN") return "accountRefused";
  const code = (error as { code?: string } | null)?.code;
  if (error instanceof IdpSessionRejectedError || code === "signed-out" || code === "session-rejected") return "signIn";
  return "pending";
}

function incompleteRemoval(failures: Record<Recovery, string[]>, localOnly: boolean): CommandFailure {
  const { pending, restoreRegistration, signIn, accountRefused, restoreLocalRecords, managerUnconfirmed, localFailures } = failures;
  const names = (spaces: string[]) => spaces.map(space => JSON.stringify(space.replace(/[\x7f-\x9f]/g, "\ufffd"))).join(", ");
  const message = ["The background service stopped.",
    pending.length && `Could not confirm disconnection from: ${names(pending)}. Check those spaces under Computers in the dashboard and remove this computer there if it is still listed.`,
    restoreRegistration.length && `Restore the original space registration for: ${names(restoreRegistration)}. Use its original discovery URL or a backup. Changing Computers in the dashboard does not restore it. If you cannot restore it, uninstall cannot verify the disconnection.`,
    signIn.length && `Sign in again with the original account for: ${names(signIn)}. Use the same daemon home as this removal.`,
    accountRefused.length && `The account host refused this computer for: ${names(accountRefused)}. Check the computer's account access or contact the account administrator before retrying.`,
    restoreLocalRecords.length && `Restore this computer's original local records for: ${names(restoreLocalRecords)}.`,
    managerUnconfirmed.length && `Manager registration removal is unconfirmed for: ${names(managerUnconfirmed)}. Uninstall will not repeat an unconfirmed Manager removal. Check Computers in the dashboard and contact the space operator to reconcile the registration.`,
    localFailures.length && `Could not finish removing local service records for: ${names(localFailures)}. Check their type and permissions.`,
    `The installation receipt was kept. Restore the required access and records before retrying removal.${!localOnly && !localFailures.length ? " Local-only removal leaves remote registrations unconfirmed." : ""}`,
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
