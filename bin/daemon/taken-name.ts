/** A space of an account whose name something else on this computer already has. An entry added by hand can make room for it, when the
 *  person says so for exactly what they were shown. */
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AuthSpaceCatalogResult } from "@cotal-ai/core";
import { prepareCatalogTargets, type NamePermit, type NameTake, type SpaceCatalogSnapshot } from "@cotal-ai/cli/space-catalog";
import { CommandFailure, daemonManagerRoot, getCurrent, meshRecordDigest, ProtectedRecordStore, readMesh, seatRecordPath, spaceSegment, withProjectTrustMigration, type MeshEntry } from "@cotal-ai/workspace";
import { unconfirmedSupervisor } from "./agent-app-sign-out.js";
import type { TakenName } from "./protocol.js";

/** Where an entry points, without a sign-in that its address may carry. */
function placeOf(server: string): string | undefined {
  try {
    const { protocol, host } = new URL(server);
    return host ? `${protocol}//${host}` : undefined;
  } catch { return undefined; }
}

export function takenName(space: string, { account, snapshot }: AuthSpaceCatalogResult, entry: MeshEntry | undefined): TakenName | undefined {
  const row = (snapshot as SpaceCatalogSnapshot | undefined)?.spaces.find(item => item.slug === space);
  if (!row || !entry) return undefined;
  const held = entry.origin === "manual" ? "by-hand" : entry.origin === "catalog" ? "account" : "here";
  const server = placeOf(entry.server), record = held === "by-hand" && !("unavailable" in row) ? meshRecordDigest(space) : undefined;
  return {
    space, label: row.name, provider: account.idpUrl, held,
    ...(held === "by-hand" && server ? { server } : {}),
    ...(getCurrent() === space ? { selected: true as const } : {}),
    ...(record ? { permit: { owner: account.ownerKey, id: row.id, entry: record } } : {}),
  };
}

/** What the background service saves for a space while it is on for this computer. */
const SERVICE_RECORDS = ["manager-host.json", "manager-cleanup.json", "service-connect.json", "service-store", "register-request.json", "service-identity.json"];

/** The agents that a folder keeps for a space: running, asleep, ended or let go. Only a missing folder means that there are none, and no
 *  names mean that it can't be read. */
function keptAgents(root: string, space: string): { readonly folder: string; readonly names?: readonly string[] } {
  const folder = dirname(seatRecordPath(root, space, "agent"));
  try { return { folder, names: [...new Set(readdirSync(folder).flatMap(file => /^(.+)\.(?:json|runtime-ref)$/.exec(file)?.[1] ?? []))].sort() }; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? { folder, names: [] } : { folder }; }
}

/** What of the entry's space is still on this computer. All of it is saved by the space's name, and an agent's record doesn't say which server
 *  it belongs to, so it would go on in the account's space. */
export function inTheWay(space: string, entry: MeshEntry, home: string): ReturnType<NameTake["inTheWay"]> {
  try {
    const service = join(home, "daemon", spaceSegment(space));
    if (SERVICE_RECORDS.some(name => existsSync(join(service, name)))) return { said: `"${space}" is still on for this computer. Turn it off first.` };
    if (unconfirmedSupervisor(entry.root, space)) return { said: `Agents may be running in "${space}", which was started in a terminal. Stop it there first.`, where: entry.root };
    const folders = [...new Set([entry.root, daemonManagerRoot(space, home)])].map(root => keptAgents(root, space)), unread = folders.find(({ names }) => !names), kept = folders.filter(({ names }) => names?.length);
    if (unread) return { said: `Cotal couldn't read which agents this computer keeps of the other "${space}".`, where: unread.folder };
    if (kept.length) return {
      said: `This computer still keeps agents of the other "${space}": ${[...new Set(kept.flatMap(({ names }) => names!))].sort().join(", ")}. Stop them first, where you started them.`,
      where: kept.map(({ folder, names }) => `${names!.join(", ")}: ${folder}`).join("\n"),
    };
    if (new ProtectedRecordStore("services", space, value => value, "definitions").list().length) return { said: `This computer still keeps services of the other "${space}". Remove them first, where you added them.` };
    return undefined;
  } catch { return { said: `Cotal couldn't read what this computer keeps of the other "${space}".` }; }
}

/** Let the account's space have the name. The entry added by hand stays beside the list of spaces, in the file that the answer names, and
 *  everything it points to goes on running. */
export async function takeName(home: string, permit: NamePermit, look: typeof inTheWay = inTheWay): Promise<{ readonly space: string; readonly kept?: string }> {
  const { space } = permit, take: NameTake = { ...permit, inTheWay: entry => look(space, entry, home) };
  await withProjectTrustMigration(true, false, () => prepareCatalogTargets({ sessionDir: home, force: true, take }));
  const now = readMesh(space), { outcome } = take;
  if (now?.origin === "catalog" && now.catalogOwner === permit.owner && now.catalogId === permit.id) return { space, ...(outcome?.kind === "aside" ? { kept: outcome.copy } : {}) };
  // A sentence with a folder in it is one for a terminal, so the app shows the folder under it.
  if (outcome?.kind === "in-the-way") throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `${outcome.said} Nothing was changed.`, outcome.where === undefined ? {} : { native: { detail: { output: outcome.where } } });
  if (outcome?.kind === "changed") throw new CommandFailure("refused", "CONFLICT", `The other "${space}" on this computer changed in the meantime. Nothing was changed.`);
  throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `Your account didn't give this space just now. Nothing was changed.`);
}
