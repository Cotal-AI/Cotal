/**
 * The attesters a space trusts for attachment attempts (`artifacts` revision 4), read fresh from the
 * space's records bucket on every check, with no cache.
 *
 *  - `attest.<role>`: one unsplit record `{ v: 1, keyIds, by, at }` naming the anchor key ids the space
 *    trusts for `dm-send` or `turn-admit`, at most 16. Absence, a deletion marker, a record that does
 *    not parse and an empty list all mean that no attester is trusted for the role. Only an operator's
 *    explicit command writes it; registering an anchor with the role does not.
 *  - `signer.<keyId>`: the §13.10 anchor, its spec in `signer.<keyId>.spec` and its revocation in
 *    `signer.<keyId>.status`.
 *
 * A key is trusted for a role only while the record names it AND its anchor resolves fresh, carries the
 * role, is not revoked and its scope covers the `artifacts` endpoint. Removing the key from the record
 * pauses every read of the attempts it accepted; revoking its anchor stops them whatever the record
 * names.
 *
 * Every read is a leader-served `STREAM.MSG.GET` on the delivery connection, by a key built here from a
 * validated role or key id.
 */
import {
  ARTIFACTS_ENDPOINT, assertAnchorScopeCovers, parseSignerAnchor, resolveAnchorForUse,
  type ArtifactAttesterRole, type SignerAnchor,
} from "@cotal-ai/core";

/** One leader-served read of a records key: `undefined` when it was never written. Throws on a
 *  deletion marker and on a read that fails. */
export type RecordRead = (key: string) => Promise<{ value: unknown } | undefined>;

const KEY_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The most key ids one `attest.<role>` record may name. */
export const ATTEST_MAX_KEYS = 16;

/** The record that switches `role` on for a space. */
export function attestRecordKey(role: ArtifactAttesterRole): string {
  return `attest.${role}`;
}

/** The key ids the space trusts for `role` now. Any read or shape failure is no attester: fail closed. */
export async function trustedKeyIds(read: RecordRead, role: ArtifactAttesterRole): Promise<string[]> {
  let rec: { value: unknown } | undefined;
  try { rec = await read(attestRecordKey(role)); } catch { return []; }
  const v = rec?.value as { v?: unknown; keyIds?: unknown } | null | undefined;
  if (v === null || v === undefined || typeof v !== "object" || v.v !== 1 || !Array.isArray(v.keyIds) || v.keyIds.length > ATTEST_MAX_KEYS) return [];
  const ids = v.keyIds as unknown[];
  return ids.every((k): k is string => typeof k === "string" && KEY_ID.test(k)) ? ids : [];
}

/** The anchor for `keyId`, read fresh: its spec, with the status record's revocation. `undefined` for a
 *  key never registered. A status that does not parse throws, so it never reads as not revoked. */
export async function readSignerAnchor(read: RecordRead, keyId: string): Promise<SignerAnchor | undefined> {
  if (!KEY_ID.test(keyId)) return undefined;
  const spec = await read(`signer.${keyId}.spec`);
  if (spec === undefined || spec.value === null || typeof spec.value !== "object") return undefined;
  const status = await read(`signer.${keyId}.status`);
  let revoked = false;
  if (status !== undefined) {
    const s = status.value as { revoked?: unknown } | null;
    if (s === null || typeof s !== "object" || (s.revoked !== undefined && typeof s.revoked !== "boolean"))
      throw new Error(`the status record of signer ${keyId} does not parse`);
    revoked = s.revoked === true;
  }
  const anchor = parseSignerAnchor(spec.value);
  return revoked ? { ...anchor, revoked: true } : anchor;
}

/** The anchor of `keyId` when the space trusts it now for `role`, used at `at`. Throws on any other
 *  answer, so a caller collapses every failure into its one refusal. */
export async function trustedAnchor(read: RecordRead, role: ArtifactAttesterRole, keyId: string, at: number): Promise<SignerAnchor> {
  if (!(await trustedKeyIds(read, role)).includes(keyId)) throw new Error(`key ${keyId} is not named in ${attestRecordKey(role)}`);
  const anchor = await resolveAnchorForUse((id) => readSignerAnchor(read, id), { keyId, role, at });
  assertAnchorScopeCovers(anchor, role, ARTIFACTS_ENDPOINT, "the artifacts endpoint");
  return anchor;
}
