/**
 * The one module that builds bucket keys. Every component is checked against a single-segment token
 * pattern first, so no caller value can reach another space's or another generation's prefix.
 *
 * `<space>` is the lowercase hex SHA-256 of the space name: fixed length, one segment, and two
 * spaces never share a prefix, whatever characters their names hold.
 *
 *   staging/<space>/<generation>/<uploadId>
 *   objects/<space>/<generation>/<digestToken>/<uploadId>
 *   staging/<space>/=proof/proof-<id>     objects/<space>/=proof/proof-<id>
 *
 * `=proof` stands where a generation would. A generation is 16 lowercase hex digits, so the two never
 * meet, and no generation's inventory lists a proof object.
 */
import { createHash } from "node:crypto";

const SPACE = /^[0-9a-f]{64}$/;
const GENERATION = /^[0-9a-f]{16}$/;
const DIGEST = /^sha256:([0-9a-f]{64})$/;
const UPLOAD_ID = /^[0-9a-f]{32}$/;
const PROOF_ID = /^proof-[0-9a-f]{32}$/;

export const PROOF_SEGMENT = "=proof";

function check(value: string, pattern: RegExp, what: string): string {
  if (!pattern.test(value)) throw new Error(`artifact-store-s3: ${what} is not a valid key token`);
  return value;
}

/** The key segment for a space name. */
export function spaceSegment(space: string): string {
  if (typeof space !== "string" || space.length === 0) throw new Error("artifact-store-s3: the space is empty");
  return createHash("sha256").update(space, "utf8").digest("hex");
}
function spaceToken(segment: string): string { return check(segment, SPACE, "the space segment"); }
export function generationToken(generation: string): string { return check(generation, GENERATION, "the generation"); }
export function uploadToken(uploadId: string): string { return check(uploadId, UPLOAD_ID, "the upload id"); }
export function proofToken(id: string): string { return check(id, PROOF_ID, "the proof id"); }

/** The 64 hex digits of a `sha256:<hex>` digest. */
export function digestToken(digest: string): string {
  const m = DIGEST.exec(digest);
  if (!m) throw new Error("artifact-store-s3: the digest is not a sha256 artifact digest");
  return m[1]!;
}

export function isGeneration(value: string): boolean { return GENERATION.test(value); }

export const stagingPrefix = (space: string, generation: string): string =>
  `staging/${spaceToken(space)}/${generationToken(generation)}/`;
export const objectsPrefix = (space: string, generation: string): string =>
  `objects/${spaceToken(space)}/${generationToken(generation)}/`;

export const stageKey = (space: string, generation: string, uploadId: string): string =>
  `${stagingPrefix(space, generation)}${uploadToken(uploadId)}`;
export const durableKey = (space: string, generation: string, digest: string, uploadId: string): string =>
  `${objectsPrefix(space, generation)}${digestToken(digest)}/${uploadToken(uploadId)}`;

export const proofStagingPrefix = (space: string): string => `staging/${spaceToken(space)}/${PROOF_SEGMENT}/`;
export const proofObjectsPrefix = (space: string): string => `objects/${spaceToken(space)}/${PROOF_SEGMENT}/`;
export const proofStageKey = (space: string, id: string): string => `${proofStagingPrefix(space)}${proofToken(id)}`;
export const proofDurableKey = (space: string, id: string): string => `${proofObjectsPrefix(space)}${proofToken(id)}`;

/** The upload id of a key listed under {@link stagingPrefix}, or undefined for anything else. */
export function parseStageKey(prefix: string, key: string): string | undefined {
  if (!key.startsWith(prefix)) return undefined;
  const rest = key.slice(prefix.length);
  return UPLOAD_ID.test(rest) ? rest : undefined;
}

/** The (digest, uploadId) of a key listed under {@link objectsPrefix}, or undefined for anything else. */
export function parseDurableKey(prefix: string, key: string): { digest: string; uploadId: string } | undefined {
  if (!key.startsWith(prefix)) return undefined;
  const parts = key.slice(prefix.length).split("/");
  if (parts.length !== 2 || !/^[0-9a-f]{64}$/.test(parts[0]!) || !UPLOAD_ID.test(parts[1]!)) return undefined;
  return { digest: `sha256:${parts[0]}`, uploadId: parts[1]! };
}

/** `CopySource` for a key in `bucket`: each segment URI-encoded, as S3 requires. */
export function copySource(bucket: string, key: string): string {
  return [bucket, ...key.split("/")].map(encodeURIComponent).join("/");
}

/** The SHA-256 of a digest in the base64 form S3 headers carry. */
export function digestToChecksum(digest: string): string {
  return Buffer.from(digestToken(digest), "hex").toString("base64");
}

/** A stored base64 SHA-256 as a digest, or undefined when it does not decode to exactly 32 bytes. */
export function checksumToDigest(checksum: string): string | undefined {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(checksum)) return undefined;
  const raw = Buffer.from(checksum, "base64");
  return raw.length === 32 ? `sha256:${raw.toString("hex")}` : undefined;
}
