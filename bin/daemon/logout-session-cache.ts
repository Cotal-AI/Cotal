import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { normalizeIdpUrl, type IdpSession } from "@cotal-ai/auth";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { acquireLock, protectedLocalDirectory, readLocalRecordSource } from "@cotal-ai/workspace";

function readRecoverableSessionMap(raw: string): { ver: 1; sessions: Record<string, IdpSession> } {
  // Only restore missing closing delimiters. Never scan for fragments or drop an unrecognized row.
  let value: unknown;
  for (const suffix of ["", "}", "}}"] as const) {
    try { value = JSON.parse(raw + suffix); break; } catch { /* incomplete document */ }
  }
  const file = value as { ver?: unknown; sessions?: unknown } | undefined;
  if (file?.ver !== 1 || !file.sessions || typeof file.sessions !== "object" || Array.isArray(file.sessions)) throw new Error("cannot recover the sign-in store without losing other sign-ins");
  for (const [key, value] of Object.entries(file.sessions)) {
    const session = value as Partial<IdpSession> | undefined;
    if (normalizeIdpUrl(key) !== key || !session || typeof session.token !== "string" || !session.token || !Number.isFinite(session.expiresAt)) {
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

function sessionCacheAccountNames(bytes: Buffer): string[] {
  // Use only structured rows. Never extract arbitrary strings from corrupted bytes.
  let cache: { ver?: unknown; sessions?: unknown } | undefined;
  const raw = bytes.toString("utf8");
  for (const suffix of ["", "}", "}}"] as const) {
    try { cache = JSON.parse(raw + suffix); break; } catch { /* incomplete document */ }
  }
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

function isRecoverable(bytes: Buffer): boolean {
  try { readRecoverableSessionMap(bytes.toString("utf8")); return true; }
  catch { return false; }
}

export function inspectDamagedSessionCache(home: string) {
  try {
    const source = readProtectedSessionCache(home);
    if (!source || isRecoverable(source.bytes)) return undefined;
    const affectedAccountNames = sessionCacheAccountNames(source.bytes);
    return { file: "session", fix: "damaged", canDeleteDamagedSession: true, ...(affectedAccountNames.length ? { affectedAccountNames } : {}) } as const;
  } catch { return undefined; }
}

export function deleteIrrecoverableSessionCache(home: string): boolean {
  protectedLocalDirectory(home, "the sign-in store folder");
  // This is the same lock auth writers use, without creating or hardening the store directory.
  const lock = acquireLock(resolve(home, "idp-sessions.lock"), { label: "IdP session cache", waitMs: 5000 });
  try {
    const source = readProtectedSessionCache(home);
    if (!source || isRecoverable(source.bytes)) return false;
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
  const file = readRecoverableSessionMap(raw);
  const session = file.sessions[normalized];
  return { session, clear: () => {
    if (!session) return false;
    if (readFileSync(path, "utf8") !== raw) throw new Error("the sign-in store changed during sign-out");
    delete file.sessions[normalized];
    writeSecretFileAtomic(path, JSON.stringify(file, null, 2));
    return true;
  } };
}
