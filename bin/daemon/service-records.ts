import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spaceFromSegment, spaceSegment } from "@cotal-ai/workspace";
import { checkDir } from "./endpoint.js";

const REGISTRATION_RECORDS = ["service-connect.json", "service-store", "register-request.json"] as const;

/** Remove only a stopped machine service's private records, never its Manager or the lifetime lock.
 *  The caller must hold the space's operation queue or the daemon's lifetime exclusion. */
export function removeServiceRecords(home: string, space: string): string[] {
  const root = join(home, "daemon");
  const dir = join(root, spaceSegment(space));
  if (!lstatSync(root, { throwIfNoEntry: false })) return [];
  checkDir(root);
  if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
  checkDir(dir);
  const records = serviceRecords(dir);
  const removed: string[] = [];
  // Forget resume first. A partial removal must not automatically reconnect after a restart.
  for (const name of records) {
    rmSync(join(dir, name), { recursive: name === "service-store" });
    removed.push(`${spaceSegment(space)}/${name}`);
  }
  return removed;
}

/** A readiness check can leave an identity without ever requesting a registration. */
export function serviceRecords(dir: string): string[] {
  return [...REGISTRATION_RECORDS, "service-identity.json"].filter(name => {
    const path = join(dir, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return false;
    if (name === "service-store") checkDir(path);
    else if (!stat.isFile()) throw new Error(`cannot read machine service record ${path}: expected a regular file`);
    return true;
  });
}

export function daemonRecordSpaces(home: string): string[] {
  const root = join(home, "daemon");
  if (!lstatSync(root, { throwIfNoEntry: false })) return [];
  checkDir(root);
  return readdirSync(root).flatMap((entry) => {
    const space = spaceFromSegment(entry);
    return space === undefined ? [] : [space];
  });
}
