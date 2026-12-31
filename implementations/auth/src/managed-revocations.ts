/**
 * Durable create-only revocation tombstones for managed agents (`<dir>/managed-revocations/<uid>.json`).
 * Written inside the actor ledger's `withManagedGrantTransaction` before the grant row is removed,
 * and read by retained-agent validation before any secret comparison so an intentional revoke is
 * distinct from a lost ledger file or a damaged local token.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertDerivedOwnerToken,
  assertLifecycleToken,
  assertValidOwnerToken,
  EpEnvelopeError,
  mkSecretDir,
  writeSecretFileCreateOnly,
} from "@cotal-ai/core";

const TOMBSTONE_DIR = "managed-revocations";
const TOMBSTONE_VER = 1;
const TOMBSTONE_KEYS = "actor,lifecycleUid,owner,revokedAt,v";

/** Closed, secret-free record attesting that one managed lifecycle was revoked. */
export interface RevocationTombstone {
  readonly v: 1;
  readonly owner: string;
  readonly actor: string;
  readonly lifecycleUid: string;
  readonly revokedAt: string;
}

function tombstoneDir(dir: string): string {
  return join(dir, TOMBSTONE_DIR);
}

function assertTombstoneDir(dir: string): string | undefined {
  const folder = tombstoneDir(dir);
  const st = lstatSync(folder, { throwIfNoEntry: false });
  if (!st) return undefined;
  if (st.isSymbolicLink() || !st.isDirectory())
    throw new EpEnvelopeError("internal", `${folder}: managed revocations store must be a real directory`);
  return folder;
}

function tombstonePath(dir: string, lifecycleUid: string): string {
  return join(tombstoneDir(dir), `${assertLifecycleToken(lifecycleUid)}.json`);
}

function readRawTombstoneFile(file: string, expectedUid: string): RevocationTombstone {
  let fd: number | undefined;
  let parsed: unknown;
  try {
    if (lstatSync(file).isSymbolicLink())
      throw new Error("revocation tombstone must be a regular non-symlink file");
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile())
      throw new Error("revocation tombstone must be a regular non-symlink file");
    parsed = JSON.parse(readFileSync(fd, "utf8"));
  } catch (e) {
    throw new EpEnvelopeError("internal", `${file}: unreadable revocation tombstone (${e instanceof Error ? e.message : String(e)})`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).sort().join(",") !== TOMBSTONE_KEYS)
    throw new EpEnvelopeError("internal", `${file}: revocation tombstone does not match closed schema`);
  const row = parsed as Record<string, unknown>;
  if (row.v !== TOMBSTONE_VER || typeof row.owner !== "string" || typeof row.actor !== "string" ||
      typeof row.lifecycleUid !== "string" || typeof row.revokedAt !== "string" || Number.isNaN(Date.parse(row.revokedAt)))
    throw new EpEnvelopeError("internal", `${file}: revocation tombstone carries invalid fields`);
  let owner: string;
  let actor: string;
  let lifecycleUid: string;
  try {
    owner = assertDerivedOwnerToken(row.owner);
    actor = assertValidOwnerToken(row.actor);
    lifecycleUid = assertLifecycleToken(row.lifecycleUid);
  } catch (e) {
    throw new EpEnvelopeError("internal", `${file}: revocation tombstone carries malformed coordinates (${e instanceof Error ? e.message : String(e)})`);
  }
  if (lifecycleUid !== expectedUid)
    throw new EpEnvelopeError("internal", `${file}: revocation tombstone lifecycleUid ${lifecycleUid} does not match filename ${expectedUid}`);
  return { v: 1, owner, actor, lifecycleUid, revokedAt: row.revokedAt };
}

/** Read a managed-agent revocation tombstone. Returns `undefined` only on confirmed absence; any
 *  symlink, corrupt file, unreadable store, or coordinate mismatch throws fail-closed. */
export function readRevocationTombstone(
  dir: string,
  owner: string,
  actor: string,
  lifecycleUid: string,
): RevocationTombstone | undefined {
  const expectedOwner = assertDerivedOwnerToken(owner);
  const expectedActor = assertValidOwnerToken(actor);
  const expectedUid = assertLifecycleToken(lifecycleUid);
  if (!assertTombstoneDir(dir)) return undefined;
  const file = tombstonePath(dir, expectedUid);
  if (!lstatSync(file, { throwIfNoEntry: false })) return undefined;
  const record = readRawTombstoneFile(file, expectedUid);
  if (record.owner !== expectedOwner || record.actor !== expectedActor || record.lifecycleUid !== expectedUid)
    throw new EpEnvelopeError("conflict", `revocation tombstone ${file} belongs to another principal or lifecycle`);
  return record;
}

/** Write a create-only, mode-0600 revocation tombstone inside the ledger transaction. Matching
 *  coordinates on an existing file are idempotent; a mismatched tombstone logs the integrity fault
 *  locally and throws `conflict` so the caller keeps the live grant row intact. */
export function writeRevocationTombstone(
  dir: string,
  target: { owner: string; actor: string; lifecycleUid: string },
): void {
  const owner = assertDerivedOwnerToken(target.owner);
  const actor = assertValidOwnerToken(target.actor);
  const lifecycleUid = assertLifecycleToken(target.lifecycleUid);
  assertTombstoneDir(dir);
  mkSecretDir(tombstoneDir(dir));
  const file = tombstonePath(dir, lifecycleUid);
  const record: RevocationTombstone = { v: 1, owner, actor, lifecycleUid, revokedAt: new Date().toISOString() };
  try {
    writeSecretFileCreateOnly(file, JSON.stringify(record, null, 2));
    return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  let existing: RevocationTombstone;
  try {
    existing = readRawTombstoneFile(file, lifecycleUid);
  } catch (e) {
    console.error(`auth-service: revocation tombstone integrity fault for ${owner}.${actor} (${lifecycleUid}): ${e instanceof Error ? e.message : String(e)}; live grant row kept`);
    throw e;
  }
  if (existing.owner === owner && existing.actor === actor && existing.lifecycleUid === lifecycleUid) return;
  console.error(
    `auth-service: revocation tombstone integrity fault for ${owner}.${actor} (${lifecycleUid}): existing tombstone at ${file} records ${existing.owner}.${existing.actor} (${existing.lifecycleUid}); live grant row kept`,
  );
  throw new EpEnvelopeError("conflict", `revocation tombstone mismatch for lifecycle ${lifecycleUid}; live grant row was not removed`);
}
