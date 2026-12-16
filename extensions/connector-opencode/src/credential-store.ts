import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { writeSecretFileAtomic } from "@cotal-ai/core/secret-fs";

export const CREDENTIAL_MARKER = ".cotal-opencode-credentials-lifecycle";
const DATA_DIR = "opencode-private-data";
const requireSqlite = createRequire(import.meta.url);

/** Load SQLite only for claimed stores, so ordinary launches keep working on older Node releases. */
function sqliteDatabase(): typeof DatabaseSync {
  try { return (requireSqlite("node:sqlite") as typeof import("node:sqlite")).DatabaseSync; }
  catch { throw new Error("OpenCode private credentials require a Node runtime with built-in SQLite enabled"); }
}

function ownedDir(path: string, uid: number, privateMode: boolean, existingSeat = false): void {
  mkdirSync(path, { mode: 0o700, recursive: true });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o7022) !== 0)
    throw new Error("unsafe OpenCode credential directory");
  if (!privateMode || (info.mode & 0o777) === 0o700) return;
  if (!existingSeat) throw new Error("OpenCode data directory is not private");
  chmodSync(path, 0o700);
}

/** Check the managed path before the launcher puts its lock or DB beneath it. */
export function prepareCredentialDirectory(home: string, uid: number): void {
  const stores = dirname(home);
  ownedDir(dirname(stores), uid, false);
  ownedDir(stores, uid, false);
  ownedDir(home, uid, true, true);
}

export function credentialStorePresent(home: string): boolean {
  return [CREDENTIAL_MARKER, DATA_DIR].some((name) => lstatSync(join(home, name), { throwIfNoEntry: false }));
}

function privateFile(path: string, uid: number) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.uid !== uid || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600))
    throw new Error("unsafe OpenCode credential file");
  return info;
}

function markedLifecycle(marker: string, uid: number): string | undefined {
  try {
    const fd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (info.isFile() && info.uid === uid && info.nlink === 1 && (info.mode & 0o7777) === 0o600 && info.size <= 129)
        return readFileSync(fd, "utf8");
    } finally { closeSync(fd); }
  } catch { /* An unproven marker cannot authorize retaining any credentials. */ }
  return undefined;
}

function checkDatabaseFiles(path: string, uid: number): boolean {
  const db = privateFile(path, uid);
  const sidecars = ["-wal", "-shm", "-journal"].map((suffix) => privateFile(path + suffix, uid));
  if (!db?.size && sidecars.some(Boolean)) throw new Error("OpenCode credential sidecars have no database");
  return !!db?.size;
}

/** SQLite may leave credentials in old WAL frames. Prove the write and the truncation separately. */
function scrubDatabase(path: string, uid: number, Database: typeof DatabaseSync): void {
  if (!checkDatabaseFiles(path, uid)) return;
  const db = new Database(path);
  try {
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON; BEGIN EXCLUSIVE");
    if (db.prepare("PRAGMA secure_delete").get()?.secure_delete !== 1)
      throw new Error("OpenCode credential secure deletion is unavailable");
    const table = db.prepare("SELECT type, sql FROM sqlite_schema WHERE name = 'credential'").get();
    if (table?.type === "table" && typeof table.sql === "string" && /^CREATE TABLE\b/i.test(table.sql)) {
      db.exec("DELETE FROM credential");
      if (db.prepare("SELECT 1 FROM credential LIMIT 1").get()) throw new Error("OpenCode credentials were not emptied");
    } else if (table || db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      throw new Error("OpenCode credential table could not be verified");
    }
    db.exec("COMMIT");
    truncateCredentialWal(db);
    // Older credential updates can have left data in free pages before secure deletion was set.
    db.exec("VACUUM");
    truncateCredentialWal(db);
  } finally { db.close(); }
  if (["-wal", "-journal"].some((suffix) => privateFile(path + suffix, uid)?.size))
    throw new Error("OpenCode credential journal was not emptied");
}

function truncateCredentialWal(db: DatabaseSync): void {
  const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  if (checkpoint?.busy !== 0 || checkpoint.log !== checkpoint.checkpointed)
    throw new Error("OpenCode credential checkpoint did not finish");
}

/** Call under the launch lock, with the old server stopped. The returned data root excludes imports. */
export function claimCredentialStore(home: string, dbPath: string, lifecycleUid: string, uid: number): string {
  const Database = sqliteDatabase();
  const marker = join(home, CREDENTIAL_MARKER);
  const data = join(home, DATA_DIR);
  const global = join(data, "opencode");
  const expected = `${lifecycleUid}\n`;
  checkDatabaseFiles(dbPath, uid);
  ownedDir(data, uid, true);
  ownedDir(global, uid, true);
  if (["auth.json", "opencode-next.db"].some((file) => lstatSync(join(global, file), { throwIfNoEntry: false })))
    throw new Error("OpenCode private data contains an unexpected import source");
  if (markedLifecycle(marker, uid) !== expected) {
    scrubDatabase(dbPath, uid, Database);
    writeSecretFileAtomic(marker, expected);
    if (markedLifecycle(marker, uid) !== expected) throw new Error("OpenCode credential marker could not be verified");
  }
  return data;
}

/** Cleanup starts by dropping the claim: even a failed scrub must not authorize the next start. */
export function clearCredentialStore(home: string, dbPath: string, uid: number): void {
  rmSync(join(home, CREDENTIAL_MARKER), { force: true });
  scrubDatabase(dbPath, uid, sqliteDatabase());
}
