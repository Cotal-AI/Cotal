/**
 * The ONE module that builds keys of the three artifact index buckets (artifact plane 4.0; security S13).
 *
 * The request path holds a body-selected `STREAM.MSG.GET` on these buckets beside their value write, so
 * a key built from a raw caller string could read any row of any principal. Every key here is built from
 * validated inputs only: a digest that matches `sha256:<64 hex>`, a concrete channel that passes the
 * channel grammar, and a caller triple of owner, actor and lifecycle tokens. A census cell asserts no
 * other module spells an index key.
 *
 * Key families (plan section 4):
 *  - attachment, channel first: `<channel>.<digestToken>`, so `<channel>.*` lists exactly one channel;
 *  - the attachment digest index: `=d.<digestToken>.<channel>`; `=` cannot start a channel token, so
 *    the two families never collide and the list filter never matches an index row;
 *  - possession and reservation: `<digestToken>.<owner>.<actor>.<lifecycleUid>`.
 *
 * `digestToken` is the 64 lowercase hex digits of the sha256: one subject token, and the digest is
 * `sha256:<digestToken>`.
 */
import { assertLifecycleToken, assertValidChannel, isConcreteChannel, principalKey } from "@cotal-ai/core";

const DIGEST = /^sha256:([0-9a-f]{64})$/;
const TOKEN = /^[0-9a-f]{64}$/;

/** The key token of a validated digest. Throws on anything else. */
export function digestToken(digest: string): string {
  const m = DIGEST.exec(digest);
  if (!m) throw new Error(`"${digest}" is not a sha256 artifact digest`);
  return m[1];
}

/** The digest a key token names. Throws on anything but 64 lowercase hex digits. */
export function digestOfToken(token: string): string {
  if (!TOKEN.test(token)) throw new Error(`"${token}" is not a digest token`);
  return `sha256:${token}`;
}

/** A concrete channel, validated. */
export function concreteChannel(channel: string): string {
  assertValidChannel(channel);
  if (!isConcreteChannel(channel)) throw new Error(`"${channel}" is not a concrete channel`);
  return channel;
}

/** The attachment row of one digest in one channel. */
export function attachmentKey(channel: string, digest: string): string {
  return `${concreteChannel(channel)}.${digestToken(digest)}`;
}

/** The filter that lists exactly one channel's attachment rows: a row has one token more than its
 *  channel, so a deeper channel's rows never match. */
export function channelAttachmentsFilter(channel: string): string {
  return `${concreteChannel(channel)}.*`;
}

/** The digest of an attachment row key found under {@link channelAttachmentsFilter} for `channel`.
 *  Throws on a key that is not exactly one digest token below that channel. */
export function attachmentKeyDigest(channel: string, key: string): string {
  const prefix = `${concreteChannel(channel)}.`;
  if (!key.startsWith(prefix)) throw new Error(`attachment key ${key} is not under channel ${channel}`);
  return digestOfToken(key.slice(prefix.length));
}

/** The digest-index row of one digest in one channel. */
export function attachmentIndexKey(digest: string, channel: string): string {
  return `=d.${digestToken(digest)}.${concreteChannel(channel)}`;
}

/** The filter that lists every digest-index row of one digest. */
export function digestIndexFilter(digest: string): string {
  return `=d.${digestToken(digest)}.>`;
}

/** The channel a digest-index row key found under {@link digestIndexFilter} names. Throws on a key that
 *  is not an index row of `digest`. */
export function indexKeyChannel(digest: string, key: string): string {
  const prefix = `=d.${digestToken(digest)}.`;
  if (!key.startsWith(prefix)) throw new Error(`index key ${key} is not an index row of ${digest}`);
  return concreteChannel(key.slice(prefix.length));
}

/** The filter that lists every possession or reservation row of one digest. */
export function digestPrincipalFilter(digest: string): string {
  return `${digestToken(digest)}.>`;
}

/** Whether a key in the attachment bucket is a digest-index row rather than a channel row. */
export function isIndexKey(key: string): boolean {
  return key.startsWith("=d.");
}

/** The channel and digest an attachment row key names (its last token is the digest). Throws on a key
 *  that is not a channel row this module would have built. */
export function parseAttachmentKey(key: string): { channel: string; digest: string } {
  if (isIndexKey(key)) throw new Error(`attachment key ${key} is a digest-index row`);
  const dot = key.lastIndexOf(".");
  if (dot <= 0) throw new Error(`attachment key ${key} names no channel`);
  return { channel: concreteChannel(key.slice(0, dot)), digest: digestOfToken(key.slice(dot + 1)) };
}

/** A caller's possession or reservation row for one digest. */
export function principalDigestKey(digest: string, caller: { owner: string; actor: string; uid: string }): string {
  return `${digestToken(digest)}.${principalKey(caller.owner, caller.actor).key}.${assertLifecycleToken(caller.uid, "lifecycleUid")}`;
}

/** The direct path's families. `=` cannot start a channel or a digest token, and the four
 *  prefixes are disjoint from each other and from the families above. */
const UPLOAD = /^[0-9a-f]{32}$/;

/** A direct upload row: `=u.<uploadId>`, in the reservation bucket. */
export function directUploadKey(uploadId: string): string {
  if (!UPLOAD.test(uploadId)) throw new Error(`"${uploadId}" is not an upload id`);
  return `=u.${uploadId}`;
}

/** A pending marker: `=p.<digestToken>.<uploadId>`, in the reservation bucket. */
export function directPendingKey(digest: string, uploadId: string): string {
  if (!UPLOAD.test(uploadId)) throw new Error(`"${uploadId}" is not an upload id`);
  return `=p.${digestToken(digest)}.${uploadId}`;
}

/** Every pending marker of one digest. */
export function directPendingFilter(digest: string): string {
  return `=p.${digestToken(digest)}.*`;
}

/** The upload id a pending marker key names, under {@link directPendingFilter} for `digest`. */
export function directPendingUpload(digest: string, key: string): string | undefined {
  const prefix = `=p.${digestToken(digest)}.`;
  if (!key.startsWith(prefix)) return undefined;
  const id = key.slice(prefix.length);
  return UPLOAD.test(id) ? id : undefined;
}

/** A digest's kept pointer: `=k.<digestToken>`, in the possession bucket. */
export function directPointerKey(digest: string): string {
  return `=k.${digestToken(digest)}`;
}

/** Every kept pointer. */
export const DIRECT_POINTER_FILTER = "=k.*";

/** The digest a kept pointer key names. */
export function directPointerDigest(key: string): string | undefined {
  if (!key.startsWith("=k.")) return undefined;
  try { return digestOfToken(key.slice(3)); } catch { return undefined; }
}

/** Every direct upload row. */
export const DIRECT_UPLOAD_FILTER = "=u.*";

/** The upload id a direct upload row key names. */
export function directUploadId(key: string): string | undefined {
  if (!key.startsWith("=u.")) return undefined;
  const id = key.slice(3);
  return UPLOAD.test(id) ? id : undefined;
}

/** The space's storage generation: `=g.current`, in the possession bucket. */
export function directGenerationKey(): string {
  return "=g.current";
}

/** Every pending marker, of every digest. */
export const DIRECT_PENDING_ALL = "=p.*.*";

const ATTEMPT = /^[0-9a-f]{32}$/;

/** One row of the part list a commit attempt prepared for an upload in parts:
 *  `=l.<uploadId>_<attempt>.<row>`, in the possession bucket. The upload id names the upload's own
 *  object. Three tokens, so no principal-row filter matches it, and the attempt scopes the rows so that
 *  a later attempt never reads an earlier one's. */
export function directPartListKey(uploadId: string, attempt: string, row: number): string {
  if (!UPLOAD.test(uploadId)) throw new Error(`"${uploadId}" is not an upload id`);
  if (!ATTEMPT.test(attempt)) throw new Error(`"${attempt}" is not a commit attempt id`);
  if (!Number.isSafeInteger(row) || row < 0) throw new Error(`${row} is not a part list row`);
  return `=l.${uploadId}_${attempt}.${row}`;
}

/** The digest and upload id a pending marker key names. */
export function parsePendingKey(key: string): { digest: string; uploadId: string } | undefined {
  const parts = key.split(".");
  if (parts.length !== 3 || parts[0] !== "=p") return undefined;
  try { return UPLOAD.test(parts[2]!) ? { digest: digestOfToken(parts[1]!), uploadId: parts[2]! } : undefined; } catch { return undefined; }
}

/** Every possession or reservation row: `<digestToken>.<owner>.<actor>.<uid>`. */
export const PRINCIPAL_ROW_FILTER = "*.*.*.*";

/** Every digest-index row, of every digest and channel. */
export const DIGEST_INDEX_ALL = "=d.>";

/** Every channel attachment row: any key of the attachment bucket that is not a digest-index row. */
export function isAttachmentRowKey(key: string): boolean {
  return !isIndexKey(key) && !key.startsWith("=");
}

/** Every part list row, of every upload and attempt. */
export const DIRECT_PART_LIST_ALL = "=l.*.*";

/** The upload id, the attempt and the row number a part list row key names. */
export function parsePartListKey(key: string): { uploadId: string; attempt: string; row: number } | undefined {
  const m = /^=l\.([0-9a-f]{32})_([0-9a-f]{32})\.(0|[1-9][0-9]{0,8})$/.exec(key);
  return m ? { uploadId: m[1]!, attempt: m[2]!, row: Number(m[3]) } : undefined;
}
