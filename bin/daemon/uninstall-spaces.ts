import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AUTH_PROVIDER_NAME, disconnectOwnedServiceEndpoint, normalizeIdpUrl, signedInMachineAccounts, withIdpSessionDir } from "@cotal-ai/auth";
import { remoteManagerClient } from "@cotal-ai/manager";
import { CommandFailure, findMesh, spaceSegment, userAuthStateDir } from "@cotal-ai/workspace";
import { readAccountComputerId } from "./account-identity.js";
import { clearUninstalledAccountSpace, readSavedSpaces } from "./account-reconcile.js";
import { writeAccountSpaceIntent } from "./account-retry.js";
import { readDaemonServiceIdentity } from "./connect.js";
import { checkDir } from "./endpoint.js";
import { managerCleanupFile } from "./manager-cleanup.js";
import { daemonManagerRoot } from "./manager-root.js";
import { createHostedManagers, daemonManagerIntentFile } from "./manager.js";
import { daemonRecordSpaces, removeServiceRecords, serviceRecords } from "./service-records.js";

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
  const pending: string[] = [], localFailures: string[] = [], removed: string[] = [];
  try {
    await withIdpSessionDir(home, async () => {
      for (const space of spaces) {
        const dir = join(home, "daemon", spaceSegment(space));
        let records: string[];
        try {
          if (lstatSync(dir, { throwIfNoEntry: false })) checkDir(dir);
          records = serviceRecords(dir);
        } catch { localFailures.push(space); continue; }
        const row = Object.hasOwn(saved, space) ? saved[space] : undefined;
        try { await disconnectSpace(home, space, managers, records, row); }
        catch { pending.push(space); continue; }
        try {
          rmSync(daemonManagerIntentFile(space, home), { force: true });
          rmSync(join(dir, "manager-refusal.json"), { force: true });
          removed.push(...removeServiceRecords(home, space));
          if (row) clearUninstalledAccountSpace(accountFile, space, row);
        } catch { localFailures.push(space); }
      }
    });
  } finally { await managers.close(); }
  if (pending.length || localFailures.length) {
    const names = (spaces: string[]) => spaces.map(space => JSON.stringify(space.replace(/[\x7f-\x9f]/g, "\ufffd"))).join(", ");
    const remote = pending.length ? `Could not confirm disconnection from: ${names(pending)}. Check Computers in the dashboard for those spaces and remove this computer if it is still listed. ` : "";
    const local = localFailures.length ? `Could not finish removing local service records for: ${names(localFailures)}. ` : "";
    throw new CommandFailure("partial", "OPERATION_PARTIAL",
      `The background service stopped. ${remote}${local}The installation receipt was kept. Retry removal after resolving these spaces.`,
      { native: { code: "UNINSTALL_CLEANUP_INCOMPLETE", detail: { pending, localFailures } } });
  }
  return removed;
}

async function disconnectSpace(home: string, space: string, managers: ReturnType<typeof createHostedManagers>, records: readonly string[], saved?: { owner: string; id: string }): Promise<void> {
  const managerRoot = daemonManagerRoot(space, home);
  const hasManager = lstatSync(managerCleanupFile(home, space), { throwIfNoEntry: false }) !== undefined || remoteManagerClient.loadRemoteManagerInstanceId(managerRoot, space) !== undefined;
  const hasService = records.some(name => name !== "service-identity.json");
  if (!hasManager && !hasService && !saved) return;
  const entry = findMesh(space);
  if (saved && entry?.catalogOwner && (entry.catalogOwner !== saved.owner || entry.catalogId !== saved.id)) throw new Error("the space's account binding changed");
  if (!saved && !!entry?.catalogOwner !== !!entry?.catalogId) throw new Error("the space's account binding is incomplete");
  const binding = saved ?? (entry?.catalogOwner && entry.catalogId ? { owner: entry.catalogOwner, id: entry.catalogId } : undefined);
  if (binding) await disconnectAccountSpace(home, binding, entry?.userAuth?.idp.url);
  if (hasManager) await managers.disconnect(space, { account: true });
  if (!hasService) return;
  if (entry?.mode !== "user" || entry.userAuth?.provider !== AUTH_PROVIDER_NAME) throw new Error("the original machine service authority is unavailable");
  const identity = readDaemonServiceIdentity(space, home);
  await disconnectOwnedServiceEndpoint({
    ...identity, dir: userAuthStateDir(entry.root, space, { readOnly: true }), sessionDir: home,
    hasConnectionRecords: records.includes("service-connect.json") || records.includes("service-store"),
  });
}

async function disconnectAccountSpace(home: string, { owner, id: spaceId }: { owner: string; id: string }, idpUrl?: string): Promise<void> {
  const pinnedIdp = idpUrl === undefined ? undefined : normalizeIdpUrl(idpUrl);
  const account = signedInMachineAccounts(home).find(account => account.ownerKey === owner && (pinnedIdp === undefined || account.idpUrl === pinnedIdp));
  if (!account) throw new Error("the space's account is not signed in");
  const machineId = readAccountComputerId(home, account);
  if (!machineId) throw new Error("the original computer identity is unavailable");
  await writeAccountSpaceIntent(home, account, machineId, spaceId, false, AbortSignal.timeout(30_000));
}
