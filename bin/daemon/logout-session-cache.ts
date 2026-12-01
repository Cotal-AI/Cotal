import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { normalizeIdpUrl, type IdpSession } from "@cotal-ai/auth";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { acquireLock, protectedLocalDirectory, readLocalRecordSource } from "@cotal-ai/workspace";

export const INCOMPATIBLE_SESSION_CACHE_MESSAGE = "This version of Cotal can't read the shared sign-in file. Cotal kept the file. Update Cotal and try again.";

export class IncompatibleSessionCacheError extends Error {
  constructor() { super(INCOMPATIBLE_SESSION_CACHE_MESSAGE); }
}

function parseSessionCache(raw: string) {
  // Only restore missing closing delimiters. Never scan for fragments or drop an unrecognized row.
  for (const suffix of ["", "}", "}}"] as const) {
    try { return JSON.parse(raw + suffix) as { ver?: unknown; sessions?: unknown } | null; } catch { /* incomplete document */ }
  }
  return undefined;
}

function isIncompatibleSessionCache(file: ReturnType<typeof parseSessionCache>): boolean {
  if (!file || typeof file !== "object" || Array.isArray(file)) return false;
  if (typeof file.ver === "number" && file.ver !== 1) return true;
  if (file.ver !== 1 || !file.sessions || typeof file.sessions !== "object" || Array.isArray(file.sessions)) return false;
  return Object.keys(file.sessions).some(key => {
    try { return normalizeIdpUrl(key) !== key; }
    catch { return true; }
  });
}

function readRecoverableSessionMap(file: ReturnType<typeof parseSessionCache>): { ver: 1; sessions: Record<string, IdpSession> } {
  if (isIncompatibleSessionCache(file)) throw new IncompatibleSessionCacheError();
  if (file?.ver !== 1 || !file.sessions || typeof file.sessions !== "object" || Array.isArray(file.sessions)) throw new Error("cannot recover the sign-in store without losing other sign-ins");
  for (const value of Object.values(file.sessions)) {
    const session = value as Partial<IdpSession> | undefined;
    if (!session || typeof session !== "object" || Array.isArray(session) || typeof session.token !== "string" || !session.token || !Number.isFinite(session.expiresAt)) {
      throw new Error("cannot recover the sign-in store without losing other sign-ins");
    }
  }
  return file as { ver: 1; sessions: Record<string, IdpSession> };
}

const SESSION_INSPECTION_LIMIT = 4 * 1024 * 1024;

function readProtectedSessionCache(home: string) {
  const path = join(home, "idp-sessions.json");
  protectedLocalDirectory(home, "the sign-in store folder");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("the sign-in store does not have a single regular file");
  const bytes = readLocalRecordSource(path, SESSION_INSPECTION_LIMIT, true);
  const current = lstatSync(path);
  if (!bytes || current.dev !== stat.dev || current.ino !== stat.ino || current.ctimeMs !== stat.ctimeMs) throw new Error("the sign-in store changed while reading it");
  return { path, bytes, stat: current };
}

function sessionCacheAccountNames(cache: ReturnType<typeof parseSessionCache>): string[] {
  // Use only structured rows. Never extract arbitrary strings from corrupted bytes.
  if (cache?.ver !== 1 || !cache.sessions || typeof cache.sessions !== "object" || Array.isArray(cache.sessions)) return [];
  const names = new Set<string>();
  for (const [key, row] of Object.entries(cache.sessions)) {
    try {
      if (normalizeIdpUrl(key) !== key) continue;
      const host = new URL(key).host;
      const label = [row?.label, row?.name].find((value): value is string => typeof value === "string" && /^[\p{L}\p{M}\p{N} .@_'’+-]{1,96}$/u.test(value) && !!value.trim() && value.trim() !== row?.token && value.trim() !== row?.sub);
      names.add(label ? `${label.trim()} (${host})` : host);
    } catch { /* no usable provider or name for this row */ }
  }
  return [...names].sort().slice(0, 20);
}

function isRecoverable(file: ReturnType<typeof parseSessionCache>): boolean {
  try { readRecoverableSessionMap(file); return true; }
  catch (error) {
    if (error instanceof IncompatibleSessionCacheError) throw error;
    return false;
  }
}

export function inspectSessionCacheRecovery(home: string) {
  try {
    const source = readProtectedSessionCache(home);
    if (!source) return undefined;
    const file = parseSessionCache(source.bytes.toString("utf8"));
    if (isRecoverable(file)) return undefined;
    const affectedAccountNames = sessionCacheAccountNames(file);
    return { file: "session", fix: "damaged", canDeleteDamagedSession: true, ...(affectedAccountNames.length ? { affectedAccountNames } : {}) } as const;
  } catch (error) {
    return error instanceof IncompatibleSessionCacheError ? { file: "session", fix: "incompatible" } as const : undefined;
  }
}

export function deleteIrrecoverableSessionCache(home: string): boolean {
  protectedLocalDirectory(home, "the sign-in store folder");
  // This is the same lock auth writers use, without creating or hardening the store directory.
  const lock = acquireLock(resolve(home, "idp-sessions.lock"), { label: "IdP session cache", waitMs: 5000 });
  try {
    const source = readProtectedSessionCache(home);
    if (!source || isRecoverable(parseSessionCache(source.bytes.toString("utf8")))) return false;
    const latest = lstatSync(source.path, { throwIfNoEntry: false });
    if (!latest || latest.dev !== source.stat.dev || latest.ino !== source.stat.ino || latest.ctimeMs !== source.stat.ctimeMs || latest.nlink !== 1)
      throw new Error("the sign-in file changed before deletion");
    unlinkSync(source.path);
    return true;
  } finally { lock.release(); }
}

export function planLocalIdpClear(home: string, normalized: string): { session?: IdpSession; clear: () => boolean } {
  const path = join(home, "idp-sessions.json");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return { clear: () => false };
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("the sign-in store is not a regular file");
  const raw = readFileSync(path, "utf8");
  const file = readRecoverableSessionMap(parseSessionCache(raw));
  const session = file.sessions[normalized];
  return { session, clear: () => {
    if (!session) return false;
    if (readFileSync(path, "utf8") !== raw) throw new Error("the sign-in store changed during sign-out");
    delete file.sessions[normalized];
    writeSecretFileAtomic(path, JSON.stringify(file, null, 2));
    return true;
  } };
}
