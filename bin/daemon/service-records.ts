import { lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { assertLifecycleToken, isAccountNkey, mkSecretDir } from "@cotal-ai/core";
import { homeCotalDir, readLocalRecordSource, spaceFromSegment, spaceSegment } from "@cotal-ai/workspace";
import { checkDir } from "./endpoint.js";

export function daemonRegisterFile(space: string, home: string = homeCotalDir()): string {
  return join(home, "daemon", spaceSegment(space), "register-request.json");
}

export function daemonIdentityFile(space: string, home: string = homeCotalDir()): string {
  return join(home, "daemon", spaceSegment(space), "service-identity.json");
}

export const DAEMON_ENDPOINT = "ai.cotal.machine";
export const SERVICE_IDENTITY_KIND = "cotal-daemon-service-identity";

export interface DaemonServiceIdentity {
  readonly v: 1;
  readonly kind: typeof SERVICE_IDENTITY_KIND;
  readonly space: string;
  readonly endpoint: typeof DAEMON_ENDPOINT;
  readonly instanceId: string;
  readonly accountPublicKey: string;
}

export function parseDaemonServiceIdentity(space: string) {
  return (raw: unknown): DaemonServiceIdentity | undefined => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const o = raw as Record<string, unknown>;
    if (Object.keys(o).sort().join(",") !== "accountPublicKey,endpoint,instanceId,kind,space,v") return undefined;
    if (o.v !== 1 || o.kind !== SERVICE_IDENTITY_KIND || o.space !== space || o.endpoint !== DAEMON_ENDPOINT || !isAccountNkey(o.accountPublicKey)) return undefined;
    if (typeof o.instanceId !== "string") return undefined;
    try { assertLifecycleToken(o.instanceId, "instanceId"); } catch { return undefined; }
    return o as unknown as DaemonServiceIdentity;
  };
}

function identityEntry(space: string, home: string) {
  const file = daemonIdentityFile(space, home);
  return { file, stat: lstatSync(file, { throwIfNoEntry: false, bigint: true }) };
}

/** The account that this computer's registration in `space` was made with. Undefined where there is none, and where its record is lost or
 *  damaged. It throws where the record can't be read. */
export function registeredAccount(space: string, home: string): string | undefined {
  const { file, stat } = identityEntry(space, home);
  if (!stat?.isFile()) return undefined;
  let saved: string;
  try { saved = readFileSync(file, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  try { return parseDaemonServiceIdentity(space)(JSON.parse(saved))?.accountPublicKey; }
  catch { return undefined; }
}

export function serviceIdentityRepairState(space: string, home: string) {
  const { file, stat } = identityEntry(space, home);
  if (!stat) return hasDaemonServiceRegistrationRecords(space, home) ? { kind: "lost" as const } : undefined;
  if (stat.isFile() && stat.size <= 4096n) {
    const bytes = readLocalRecordSource(file, 4096, true);
    if (!bytes) return undefined;
    try { if (parseDaemonServiceIdentity(space)(JSON.parse(bytes.toString()))) return undefined; } catch { /* malformed JSON */ }
  }
  return { kind: "damaged" as const, fingerprint: `${stat.dev}:${stat.ino}:${stat.ctimeNs}` };
}

export function serviceIdentityRepairSpaces(home: string): { space: string; damaged?: true }[] {
  const root = join(home, "daemon");
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const space = entry.isDirectory() ? spaceFromSegment(entry.name) : undefined;
    if (space === undefined) return [];
    try {
      const state = serviceIdentityRepairState(space, home);
      return state ? [{ space, ...(state.kind === "damaged" ? { damaged: true as const } : {}) }] : [];
    }
    catch { return []; }
  });
}

export function hasDaemonServiceRegistrationRecords(space: string, home: string): boolean {
  const dir = join(home, "daemon", spaceSegment(space));
  return [daemonRegisterFile(space, home), join(dir, "service-connect.json"), join(dir, "service-store")]
    .some(path => lstatSync(path, { throwIfNoEntry: false }) !== undefined);
}

/** The spaces that this computer registered its service with, whether or not it is approved or connected. An uninstall removes these records. */
export function registeredServiceSpaces(home: string): string[] {
  const root = join(home, "daemon");
  try {
    return readdirSync(root).flatMap(entry => {
      const space = spaceFromSegment(entry);
      return space !== undefined && hasDaemonServiceRegistrationRecords(space, home) ? [space] : [];
    });
  } catch { return []; }
}

/** Remove only a stopped machine service's private records, never its Manager or the lifetime lock.
 *  The caller must hold the space's operation queue or the daemon's lifetime exclusion. */
export function removeServiceRecords(home: string, space: string): string[] {
  const root = join(home, "daemon");
  const dir = join(root, spaceSegment(space));
  if (!lstatSync(root, { throwIfNoEntry: false })) return [];
  checkDir(root);
  if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
  checkDir(dir);
  const removed: string[] = [];
  const damaged = serviceIdentityRepairState(space, home)?.kind === "damaged";
  if (damaged) {
    // mkdtemp reserves an empty directory exclusively; rename cannot replace another saved entry.
    const saved = mkdtempSync(join(dir, ".damaged-service-identity-"));
    mkSecretDir(saved);
    renameSync(daemonIdentityFile(space, home), join(saved, "service-identity.json"));
    removed.push(`${spaceSegment(space)}/service-identity.json`);
  }
  // Forget resume first. A partial removal must not automatically reconnect after a restart.
  for (const name of ["service-connect.json", "service-store", "register-request.json", ...readdirSync(dir).filter(name => /^register-request\.json\.again-[0-9a-f]{32}$/.test(name)), "service-identity.json"]) {
    if (damaged && name === "service-identity.json") continue;
    const path = join(dir, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) continue;
    if (name === "service-store") checkDir(path);
    else if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`cannot remove machine service record ${path}: expected a regular file`);
    rmSync(path, { recursive: name === "service-store" });
    removed.push(`${spaceSegment(space)}/${name}`);
  }
  return removed;
}

/** Remove every space's service records after daemon shutdown, under its lifetime exclusion. */
export function removeAllServiceRecords(home: string): string[] {
  const root = join(home, "daemon");
  if (!lstatSync(root, { throwIfNoEntry: false })) return [];
  checkDir(root);
  return readdirSync(root).flatMap((entry) => {
    const space = spaceFromSegment(entry);
    return space === undefined ? [] : removeServiceRecords(home, space);
  });
}
