import { acquireLock, mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { deleteIdpSpaceCatalog, loadIdpSession, normalizeIdpUrl } from "@cotal-ai/auth";
import { readLocalRecordSource, removeCatalogAccount } from "@cotal-ai/workspace";
import { readdirSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { applyOwnedFileAccess, planOwnedFileAccess, type PlannedFileAccess } from "./logout-entry-permissions.js";

interface PendingCleanup { idp: string; sub: string; credentialsKept?: true }
const folder = (home: string) => join(home, "daemon", "sign-out-cleanup");
const key = ({ idp, sub }: PendingCleanup) => createHash("sha256").update(JSON.stringify([idp, sub])).digest("hex");

export function recordLogoutCleanup(home: string, cleanup: PendingCleanup): void {
  const dir = folder(home);
  mkSecretDir(dir);
  writeSecretFileAtomic(join(dir, `${key(cleanup)}.json`), JSON.stringify(cleanup));
}

export function pendingLogoutCleanups(home: string): string[] {
  try { return readdirSync(folder(home)).filter(file => /^[a-f0-9]{64}\.json$/.test(file)).sort().map(file => file.slice(0, -5)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

export function planLogoutCleanupAccess(home: string): PlannedFileAccess | undefined {
  const path = join(home, "space-catalogs.json");
  try { readLocalRecordSource(path); }
  catch (probe) {
    if (["EACCES", "EPERM"].includes(((probe as Error).cause as NodeJS.ErrnoException | undefined)?.code ?? ""))
      return planOwnedFileAccess(home, path, 0o600, false);
  }
}

export function finishLogoutCleanup(home: string, id: string, access?: { planned: PlannedFileAccess; changed: boolean }): void {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("invalid sign-out cleanup record");
  const path = join(folder(home), `${id}.json`);
  const lock = acquireLock(join(home, "idp-sessions.lock"), { label: "IdP session cache", waitMs: 5000 });
  try {
    const bytes = readLocalRecordSource(path, 16_384, true);
    if (!bytes) return;
    const item = JSON.parse(bytes.toString("utf8")) as PendingCleanup;
    if (typeof item?.idp !== "string" || normalizeIdpUrl(item.idp) !== item.idp || typeof item.sub !== "string" || !item.sub || key(item) !== id)
      throw new Error("invalid sign-out cleanup record");
    if (item.credentialsKept) throw new Error("Cotal couldn't remove some space credentials.");
    if (loadIdpSession(home, item.idp)?.sub !== item.sub) {
      if (access && !access.changed) {
        if (applyOwnedFileAccess(home, access.planned) !== "changed") throw new Error("Cotal couldn't confirm access to the saved space catalog.");
        access.changed = true;
      }
      const owner = deleteIdpSpaceCatalog(home, item.idp, item.sub);
      const prior = process.env.COTAL_HOME;
      try {
        process.env.COTAL_HOME = resolve(home);
        if (removeCatalogAccount(owner).credentialsKept.length) {
          recordLogoutCleanup(home, { ...item, credentialsKept: true });
          throw new Error("Cotal couldn't remove some space credentials.");
        }
      }
      finally { if (prior === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = prior; }
    }
    rmSync(path);
  } finally { lock.release(); }
}
