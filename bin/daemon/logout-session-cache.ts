import { createHash } from "node:crypto";
import { lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { normalizeIdpUrl, type IdpSession } from "@cotal-ai/auth";
import { windowsDirSecurity, windowsUserSid } from "@cotal-ai/seat";
import { acquireLockAsync, checkIdpUrl, protectedLocalDirectory, readLocalRecordSource } from "@cotal-ai/workspace";
import { checkDir } from "./endpoint.js";

export const INCOMPATIBLE_SIGN_IN = "A newer version of Cotal may have written the saved sign-in (idp-sessions.json), so Cotal kept the file. Update Cotal and try again. If that doesn't help, the file is damaged: rename it and sign in again.";
export const SIGN_IN_FILE_KEPT = "Cotal couldn't delete the file. Nothing was changed.";
export const SIGN_IN_FILE_TITLE = "Cotal can't read your saved sign-in";

type Damaged = { readonly kind: "damaged"; readonly digest: string; readonly names: readonly string[] };
export type SignInFileIssue = Damaged | { readonly kind: "incompatible" };

function parse(bytes: Buffer): { value: unknown; complete: boolean } {
  const text = bytes.toString("utf8");
  for (const suffix of ["", "}", "}}"]) {
    try { return { value: JSON.parse(text + suffix), complete: suffix === "" }; } catch { /* Only restore missing closing delimiters. */ }
  }
  return { value: undefined, complete: false };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function validSession(row: Record<string, unknown> | undefined): row is Record<string, unknown> {
  return !!row && typeof row.token === "string" && !!row.token && Number.isFinite(row.expiresAt);
}

export function readRecoverableSessionMap(raw: string): { ver: 1; sessions: Record<string, IdpSession> } {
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

function classify(bytes: Buffer): SignInFileIssue | undefined {
  const { value, complete } = parse(bytes);
  const file = record(value);
  const rows = record(file?.sessions);
  if (file && Object.hasOwn(file, "ver") && file.ver !== 1) return { kind: "incompatible" };
  if (rows && Object.keys(rows).some(key => !checkIdpUrl(key).ok || normalizeIdpUrl(key) !== key)) return { kind: "incompatible" };
  const names = new Set<string>();
  if (file?.ver === 1 && rows) {
    let readable = complete;
    for (const value of Object.values(rows)) {
      const row = record(value);
      if (!validSession(row)) { readable = false; continue; }
      const name = [row.label, row.name].find((text): text is string => typeof text === "string"
        && /^[\p{L}\p{M}\p{N} .@_'’+-]{1,96}$/u.test(text) && !!text.trim() && text.trim() !== row.token && text.trim() !== row.sub);
      if (name) names.add(name.trim());
    }
    if (readable) return undefined;
  }
  return { kind: "damaged", digest: createHash("sha256").update(bytes).digest("hex"), names: [...names].sort().slice(0, 20) };
}

function read(home: string) {
  const path = join(home, "idp-sessions.json");
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before) return undefined;
  protectedLocalDirectory(home, "the sign-in file folder");
  if (process.platform === "win32") checkDir(home);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw new Error(SIGN_IN_FILE_KEPT);
  if (process.platform === "win32") {
    const security = windowsDirSecurity(path);
    const user = windowsUserSid();
    const trusted = new Set([user, "S-1-5-18", "S-1-5-32-544"]);
    if (security.reparse || security.directory || security.owner !== user || !security.aces
      || security.aces.some(ace => ace.type !== 1 && (ace.type !== 0 || !ace.sid || (ace.mask !== 0 && !trusted.has(ace.sid))))) throw new Error(SIGN_IN_FILE_KEPT);
  }
  const bytes = readLocalRecordSource(path, 4 * 1024 * 1024, true);
  const after = lstatSync(path);
  if (!bytes || before.dev !== after.dev || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs || after.nlink !== 1) throw new Error(SIGN_IN_FILE_KEPT);
  return { path, bytes, stat: after };
}

export function signInFileIssue(home: string): SignInFileIssue | undefined {
  return readSignInFileStatus(home) ?? undefined;
}

/** What keeps a sign-out from going on and only deleting the file can end. A file that just misses its end isn't one: signing out on this
 *  computer only takes the one account out of it and keeps the others. */
export function signOutFileIssue(home: string): SignInFileIssue | undefined {
  try {
    const file = read(home);
    if (!file) return undefined;
    try { readRecoverableSessionMap(file.bytes.toString("utf8")); return undefined; }
    catch { return classify(file.bytes); }
  } catch { return undefined; }
}

/** Null proves the file is absent or readable. Undefined means the protected read couldn't establish either. */
export function readSignInFileStatus(home: string): SignInFileIssue | null | undefined {
  try { const file = read(home); return (file && classify(file.bytes)) ?? null; }
  catch { return undefined; }
}

export function signInFileRefusal(home: string) {
  const issue = signInFileIssue(home);
  return issue && { code: "SCHEMA_INVALID" as const, message: issue.kind === "incompatible" ? INCOMPATIBLE_SIGN_IN : SIGN_IN_FILE_TITLE, detail: { signInFile: issue } };
}

export async function deleteDamagedSignIn(home: string, digest: string): Promise<"deleted" | "readable" | "incompatible"> {
  protectedLocalDirectory(home, "the sign-in file folder");
  if (process.platform === "win32") checkDir(home);
  const lock = await acquireLockAsync(join(home, "idp-sessions.lock"), { label: "sign-in file", waitMs: 5000 });
  try {
    const file = read(home), issue = file && classify(file.bytes);
    if (!file || !issue) return "readable";
    if (issue.kind === "incompatible") return "incompatible";
    if (issue.digest !== digest) throw new Error(SIGN_IN_FILE_KEPT);
    const latest = read(home);
    if (!latest || latest.stat.dev !== file.stat.dev || latest.stat.ino !== file.stat.ino || latest.stat.ctimeMs !== file.stat.ctimeMs || !latest.bytes.equals(file.bytes)) throw new Error(SIGN_IN_FILE_KEPT);
    unlinkSync(file.path);
    return "deleted";
  } finally { lock.release(); }
}
