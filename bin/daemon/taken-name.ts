/** A space of an account whose name something else on this computer already has. An entry added by hand can make room for it, when the
 *  person says so for exactly what they were shown. */
import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AuthSpaceCatalogResult } from "@cotal-ai/core";
import { prepareCatalogTargets, type NamePermit, type NameTake, type SpaceCatalogSnapshot } from "@cotal-ai/cli/space-catalog";
import { CommandFailure, daemonManagerRoot, getCurrent, meshRecordDigest, ProtectedRecordStore, readMesh, seatRecordPath, spaceSegment, withProjectTrustMigration, type MeshEntry } from "@cotal-ai/workspace";
import { unconfirmedSupervisor } from "./agent-app-sign-out.js";
import { managerCleanupFile, readManagerCleanup } from "./manager-cleanup.js";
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

/** What the background service saves for a space while it is on for this computer. Turning the space off removes all of it. */
const SERVICE_RECORDS = ["manager-host.json", "service-connect.json", "service-store", "register-request.json", "service-identity.json"];

/** A Stop that keeps the conversation leaves a record that says so. Such an agent doesn't run, and nothing starts it again by itself. */
function ended(root: string, space: string, name: string): boolean {
  try {
    const { version, state } = JSON.parse(readFileSync(seatRecordPath(root, space, name), "utf8")) as { version?: unknown; state?: unknown };
    return version === "cotal-seat-record/v2" && state === "ended";
  } catch { return false; }
}

/** The agents that a folder keeps for a space: running, asleep or let go. Only a missing folder means that there are none, and no names mean
 *  that it can't be read. */
function keptAgents(root: string, space: string): { readonly folder: string; readonly names?: readonly string[] } {
  const folder = dirname(seatRecordPath(root, space, "agent"));
  try {
    const files = readdirSync(folder), names = new Set(files.flatMap(file => /^(.+)\.(?:json|runtime-ref)$/.exec(file)?.[1] ?? []));
    return { folder, names: [...names].filter(name => files.includes(`${name}.runtime-ref`) || !ended(root, space, name)).sort() };
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? { folder, names: [] } : { folder }; }
}

/** What of the entry's space is still on this computer. All of it is saved by the space's name, and an agent's record doesn't say which server
 *  it belongs to, so it would go on in the account's space. */
function inTheWay(space: string, entry: MeshEntry, home: string): ReturnType<NameTake["inTheWay"]> {
  const service = join(home, "daemon", spaceSegment(space));
  let where = service;
  try {
    if (SERVICE_RECORDS.some(name => lstatSync(join(service, name), { throwIfNoEntry: false }))) return { said: `"${space}" is still on for this computer. Turn it off first.` };
    const cleanup = readManagerCleanup(home, space);
    if (cleanup && cleanup.phase !== "hosted") return { said: `"${space}" isn't completely off for this computer yet. Its row says what is left to do.` };
    // The space may know this host, and no row says so.
    if (cleanup?.instanceId) return { said: `"${space}" isn't completely off for this computer yet. Finish that in a terminal first.`, where: `cotal daemon service-disconnect --space ${space}` };
    where = entry.root;
    if (unconfirmedSupervisor(entry.root, space)) return { said: `Agents may be running in "${space}", which was started in a terminal. Stop it there first.`, where };
    const folders = [...new Set([entry.root, daemonManagerRoot(space, home)])].map(root => keptAgents(root, space)), unread = folders.find(({ names }) => !names), kept = folders.filter(({ names }) => names?.length);
    if (unread) return { said: `Cotal couldn't read which agents this computer keeps of the other "${space}".`, where: unread.folder };
    if (kept.length) return {
      said: `This computer still keeps agents of the other "${space}": ${[...new Set(kept.flatMap(({ names }) => names!))].sort().join(", ")}. Stop them first, where you started them.`,
      where: kept.map(({ folder, names }) => `${names!.join(", ")}: ${folder}`).join("\n"),
    };
    where = join(home, "services");
    const services = new ProtectedRecordStore("services", space, value => value, "definitions").list().map(({ name }) => name);
    if (services.length) return {
      said: `This computer still keeps services of the other "${space}": ${services.join(", ")}. Remove them in a terminal first.`,
      // What `cotal up` saved goes with its own commands, and `service remove` refuses it.
      where: services.some(name => name.startsWith("stack-")) ? `In ${entry.root}:\ncotal down --space ${space} --yes\ncotal space forget ${space}` : services.map(name => `cotal service remove ${name} --space ${space}`).join("\n"),
    };
    return undefined;
  } catch { return { said: `Cotal couldn't read what this computer keeps of the other "${space}".`, where }; }
}

/** Let the account's space have the name. The entry added by hand stays beside the list of spaces, in the file that the answer names, and
 *  everything it points to goes on running. */
export async function takeName(home: string, permit: NamePermit): Promise<{ readonly space: string; readonly kept?: string }> {
  const { space } = permit, take: NameTake = { ...permit, inTheWay: entry => {
    const blocked = inTheWay(space, entry, home);
    // A host that never reached its space leaves this record when the space is turned off. It names nothing there, and with it no host of
    // the account's space would start.
    if (!blocked) rmSync(managerCleanupFile(home, space), { force: true });
    return blocked;
  } };
  await withProjectTrustMigration(true, false, () => prepareCatalogTargets({ sessionDir: home, force: true, take }));
  const now = readMesh(space), { outcome } = take, kept = outcome?.kind === "aside" ? outcome.copy : undefined;
  if (now?.origin === "catalog" && now.catalogOwner === permit.owner && now.catalogId === permit.id) return { space, ...(kept === undefined ? {} : { kept }) };
  // A sentence with a folder or a command in it is one for a terminal, so the app shows that under the sentence.
  const under = (output: string | undefined) => output === undefined ? {} : { native: { detail: { output } } };
  // An earlier list that had the space was applied first, and the account's own list of now doesn't have it.
  if (kept !== undefined) throw new CommandFailure("partial", "OPERATION_PARTIAL", `Your account doesn't have this space any more. The entry that was added by hand is off the list now, and a copy of it is kept.`, under(kept));
  if (outcome?.kind === "in-the-way") throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `${outcome.said} Nothing was changed.`, under(outcome.where));
  if (outcome?.kind === "changed") throw new CommandFailure("refused", "CONFLICT", `The other "${space}" on this computer changed in the meantime. Nothing was changed.`);
  throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `Your account didn't give this space just now. Nothing was changed.`);
}
