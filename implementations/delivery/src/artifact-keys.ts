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
 *  - possession and reservation: `<digestToken>.<owner>.<actor>.<lifecycleUid>`;
 *  - an attachment attempt (revision 4): `=t.<attemptId>`, in the attachment bucket.
 *
 * A digest is held by a channel or by an accepted attempt. An attempt holds its digest the way a
 * channel does, under the holder name `=a.<attemptId>`: its hold row `=a.<attemptId>.<digestToken>`
 * and its digest-index row `=d.<digestToken>.=a.<attemptId>`. So every pass that asks the digest index
 * whether anything still holds a digest sees an accepted attempt as it sees a channel attachment, and
 * `<channel>.*` never lists a hold: `=` cannot start a channel token.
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

/** An attempt id: 128 random bits in unpadded base64url. */
const ATTEMPT = /^[A-Za-z0-9_-]{22}$/;

/** A validated attempt id. Throws on anything else. */
export function attemptId(id: string): string {
  if (typeof id !== "string" || !ATTEMPT.test(id)) throw new Error(`"${id}" is not an attempt id`);
  return id;
}

/** The holder name an accepted attempt holds its digest under. */
export function attemptHolder(id: string): string {
  return `=a.${attemptId(id)}`;
}

/** A digest's holder, validated: a concrete channel, or an attempt's holder name. */
function holder(name: string): string {
  return name.startsWith("=a.") ? attemptHolder(name.slice(3)) : concreteChannel(name);
}

/** The attachment row of one digest in one channel, or an attempt's hold row of its digest. */
export function attachmentKey(channel: string, digest: string): string {
  return `${holder(channel)}.${digestToken(digest)}`;
}

/** An attempt row: `=t.<attemptId>`, in the attachment bucket. */
export function attemptKey(id: string): string {
  return `=t.${attemptId(id)}`;
}

/** Every attempt row. */
export const ATTEMPT_ROW_FILTER = "=t.*";

/** Every attempt hold row. */
export const ATTEMPT_HOLD_FILTER = "=a.*.*";

/** The attempt id an attempt row key names. */
export function attemptIdOfKey(key: string): string | undefined {
  if (!key.startsWith("=t.")) return undefined;
  const id = key.slice(3);
  return ATTEMPT.test(id) ? id : undefined;
}

/** One sender row of an attempt: `=s.<owner>.<actor>.<uid>.<attemptId>`, in the attachment bucket. It
 *  counts toward the sender's bound on open attempts. */
export function attemptSenderKey(from: { owner: string; actor: string; uid: string }, id: string): string {
  return `=s.${principalKey(from.owner, from.actor).key}.${assertLifecycleToken(from.uid, "lifecycleUid")}.${attemptId(id)}`;
}

/** Every sender row of one sender lifecycle. */
export function attemptSenderFilter(from: { owner: string; actor: string; uid: string }): string {
  return `=s.${principalKey(from.owner, from.actor).key}.${assertLifecycleToken(from.uid, "lifecycleUid")}.*`;
}

/** Every sender row. */
export const ATTEMPT_SENDER_FILTER = "=s.*.*.*.*";

/** The attempt id and digest an attempt hold row key names. */
export function parseHoldKey(key: string): { attemptId: string; digest: string } | undefined {
  const parts = key.split(".");
  if (parts.length !== 3 || parts[0] !== "=a" || !ATTEMPT.test(parts[1]!)) return undefined;
  try { return { attemptId: parts[1]!, digest: digestOfToken(parts[2]!) }; } catch { return undefined; }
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

/** The digest-index row of one digest in one channel, or under one attempt's holder name. */
export function attachmentIndexKey(digest: string, channel: string): string {
  return `=d.${digestToken(digest)}.${holder(channel)}`;
}

/** The filter that lists every digest-index row of one digest. */
export function digestIndexFilter(digest: string): string {
  return `=d.${digestToken(digest)}.>`;
}

/** The holder a digest-index row key found under {@link digestIndexFilter} names: a channel, or an
 *  attempt's holder name. Throws on a key that is not an index row of `digest`. */
export function indexKeyChannel(digest: string, key: string): string {
  const prefix = `=d.${digestToken(digest)}.`;
  if (!key.startsWith(prefix)) throw new Error(`index key ${key} is not an index row of ${digest}`);
  return holder(key.slice(prefix.length));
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
