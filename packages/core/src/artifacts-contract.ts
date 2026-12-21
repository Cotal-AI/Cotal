/**
 * The `artifacts` endpoint's wire contract (artifact plane 5.1; endpoint name a draft). The delivery
 * daemon serves it. Every command is untargeted and ephemeral. An agent may send a request only when it
 * was minted with the `artifacts` capability token (`ARTIFACTS_CAPABILITY` in endpoint-grants.ts); no
 * baseline credential carries these rows. The commands still authorize each call against the caller's
 * live read rule and possession, never against the grant alone.
 *
 * The commands: `put-begin`, `put-chunk`, `put-commit` stage, hash and commit bytes; `fetch-begin` and
 * `fetch-chunk` read them back for a channel the caller may read; `list` pages a channel's attachments;
 * `confirm-attach` attaches a committed artifact to the channel the caller published it on; `pin` clears
 * an attachment's expiry. Bytes ride base64 in `data`.
 *
 * Revision 3 adds the direct path for a store that takes bytes itself: a caller that sends
 * `accept: ["link"]` gets, from such a store, an upload link on `put-begin` and one range link per
 * `fetch-chunk`, and no artifact byte passes through the daemon. On any other store `accept` changes
 * nothing.
 */
import { buildClusterArtifacts, buildClusterDocument, type ClusterDocument } from "./endpoint-cluster.js";
import type { ContractClosureManifest } from "./contract-manifest.js";
import { serviceContractTable } from "./schema-profile.js";

export const ARTIFACTS_ENDPOINT = "artifacts";
export const ARTIFACTS_CLUSTER_URN = "ai.cotal.artifacts";
export const ARTIFACTS_LIST_COMMAND = "list";
export const ARTIFACTS_PUT_BEGIN_COMMAND = "put-begin";
export const ARTIFACTS_PUT_CHUNK_COMMAND = "put-chunk";
export const ARTIFACTS_PUT_COMMIT_COMMAND = "put-commit";
export const ARTIFACTS_FETCH_BEGIN_COMMAND = "fetch-begin";
export const ARTIFACTS_FETCH_CHUNK_COMMAND = "fetch-chunk";
export const ARTIFACTS_CONFIRM_ATTACH_COMMAND = "confirm-attach";
export const ARTIFACTS_PIN_COMMAND = "pin";

/** The largest artifact one put may stage (plan section 8; a draft value, open for the owner). A named
 *  constant so A3's admission hook can replace how the limit is decided. */
export const ARTIFACT_MAX_BYTES = 256 * 1024 * 1024;
/** Concurrent staged uploads one caller lifecycle may hold. */
export const ARTIFACT_MAX_STAGED_UPLOADS = 4;
/** Bytes one caller lifecycle may hold staged across its uploads, charged at `put-begin`. */
export const ARTIFACT_MAX_STAGED_BYTES = 512 * 1024 * 1024;
/** How long an attachment lives unless pinned (plan section 7). */
export const ARTIFACT_ATTACHMENT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** How long a commit's reservation protects its bytes from the sweep while its confirm is pending. */
export const ARTIFACT_RESERVATION_TTL_MS = 24 * 60 * 60 * 1000;
/** How long a begun, uncommitted upload is held before it is dropped. */
export const ARTIFACT_STAGE_TTL_MS = 60 * 60 * 1000;
/** The largest raw chunk one `put-chunk` or `fetch-chunk` carries, before fitting it to the broker. */
export const ARTIFACT_CHUNK_MAX = 128 * 1024;

/** The most rows one `list` page carries. A page is also cut short to fit a broker message. */
export const ARTIFACTS_LIST_PAGE_LIMIT = 100;

/** The contract revision this module publishes. */
export const ARTIFACTS_CONTRACT_REVISION = 3;
/** What a revision 3 caller may say it can do: take a short-lived link instead of inline bytes. */
export const ARTIFACTS_ACCEPT_LINK = "link";
/** The largest range one direct `fetch-chunk` link covers. */
export const ARTIFACT_RANGE_MAX = 8 * 1024 * 1024;
/** The longest a store link may stay usable for starting a request. */
export const ARTIFACT_LINK_MAX_TTL_SECONDS = 300;

/** The digest form every artifact reference carries (SPEC section 5). */
const DIGEST = { type: "string", pattern: "^sha256:[0-9a-f]{64}$" } as const;
/** A policy channel's character set. The schema profile refuses a repeated group with a quantifier
 *  inside, so empty segments and wildcards are refused by the handler's `assertValidChannel` and
 *  concrete-channel check, never by this pattern alone. */
const CHANNEL = { type: "string", minLength: 1, maxLength: 4096, pattern: "^[A-Za-z0-9_-][A-Za-z0-9_.-]*$" } as const;

export interface ArtifactsListInput {
  channel: string;
  limit?: number;
  /** The last digest of the previous page. */
  after?: string;
}

/** One attachment as the commit recorded it: never the carrying message's claims (plan section 3). */
export interface ArtifactsListRow {
  digest: string;
  name: string;
  mediaType: string;
  size: number;
  /** When the attachment was confirmed, epoch milliseconds. */
  attachedAt: number;
  /** When it lapses unless pinned, epoch milliseconds; absent when pinned. */
  expiresAt?: number;
  pinned: boolean;
}

export interface ArtifactsListOutput {
  rows: ArtifactsListRow[];
  next?: string;
}

const LIST_INPUT = {
  type: "object",
  additionalProperties: false,
  required: ["channel"],
  properties: {
    channel: CHANNEL,
    limit: { type: "integer", minimum: 1, maximum: ARTIFACTS_LIST_PAGE_LIMIT },
    after: DIGEST,
  },
} as const;

const LIST_OUTPUT = {
  type: "object",
  additionalProperties: false,
  required: ["rows"],
  properties: {
    rows: {
      type: "array",
      maxItems: ARTIFACTS_LIST_PAGE_LIMIT,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["digest", "name", "mediaType", "size", "attachedAt", "pinned"],
        properties: {
          digest: DIGEST,
          name: { type: "string", minLength: 1, maxLength: 256 },
          mediaType: { type: "string", minLength: 1, maxLength: 256 },
          size: { type: "integer", minimum: 0 },
          attachedAt: { type: "integer", minimum: 0 },
          expiresAt: { type: "integer", minimum: 0 },
          pinned: { type: "boolean" },
        },
      },
    },
    next: DIGEST,
  },
} as const;

/** Base64 of one raw chunk. The upper bound is the base64 length of the largest raw chunk; the live
 *  broker limit is enforced separately, per call, by the client and by `replyFits`. */
const DATA = { type: "string", maxLength: 4 * Math.ceil(ARTIFACT_CHUNK_MAX / 3), pattern: "^[A-Za-z0-9+/]*={0,2}$" } as const;
const UPLOAD_ID = { type: "string", pattern: "^[0-9a-f]{32}$" } as const;
const NAME = { type: "string", minLength: 1, maxLength: 256 } as const;
const MEDIA_TYPE = { type: "string", minLength: 1, maxLength: 256 } as const;
const SIZE = { type: "integer", minimum: 0, maximum: ARTIFACT_MAX_BYTES } as const;
const OFFSET = { type: "integer", minimum: 0, maximum: ARTIFACT_MAX_BYTES } as const;
const SEQ = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const ACCEPT = { type: "array", maxItems: 1, uniqueItems: true, items: { const: ARTIFACTS_ACCEPT_LINK } } as const;
/** A store link. The URL is a bearer for one key or one range: it rides only in this reply and is
 *  never logged or stored. `headers` are the exact headers signed into it. */
const LINK = {
  type: "object",
  additionalProperties: false,
  required: ["url", "headers", "expiresAt"],
  properties: {
    url: { type: "string", minLength: 1, maxLength: 8192, pattern: "^https?://" },
    headers: {
      type: "object",
      maxProperties: 16,
      propertyNames: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9-]+$" },
      additionalProperties: { type: "string", maxLength: 1024 },
    },
    expiresAt: { type: "string", minLength: 1, maxLength: 64 },
  },
} as const;

/** What a caller may accept in place of inline bytes (revision 3). */
export type ArtifactsAccept = (typeof ARTIFACTS_ACCEPT_LINK)[];
/** A short-lived store link and the exact headers signed into it. */
export interface ArtifactsLink { url: string; headers: Record<string, string>; expiresAt: string }
export interface ArtifactsPutBeginInput { name: string; mediaType: string; size: number; digest: string; accept?: ArtifactsAccept }
/** `upload` is present only on a store that takes bytes directly: PUT the bytes there, then commit. */
export interface ArtifactsPutBeginOutput { uploadId: string; upload?: ArtifactsLink }
export interface ArtifactsPutChunkInput { uploadId: string; seq: number; data: string }
export interface ArtifactsPutChunkOutput { received: number }
export interface ArtifactsPutCommitInput { uploadId: string }
export interface ArtifactsPutCommitOutput { digest: string; size: number }

/** Revision 4's put command for one part of an upload in parts (a draft name). */
export const ARTIFACTS_PUT_PART_COMMAND = "put-part";
/** What a revision 4 caller may also accept: an upload in parts. */
export const ARTIFACTS_ACCEPT_PARTS = "parts";
/** The smallest part size the server picks when the store allows it (SPEC 13.23.5 **Size and part size**). */
export const ARTIFACT_PART_FLOOR_BYTES = 16 * 1024 * 1024;
/** How long an upload in parts may stay open after `put-begin` before it is aborted. */
export const ARTIFACT_PARTS_END_MS = 7 * 24 * 60 * 60 * 1000;
/** The most unexpired part links one upload holds. */
export const ARTIFACT_MAX_PART_LINKS = 16;
/** A revision 4 link: a revision 3 link plus `origin`, the scheme, host and port of `url`. */
export interface ArtifactsLinkR4 extends ArtifactsLink { origin: string }
/** Revision 4 `put-begin`: `size` when the caller knows it, else `maxSize`, a ceiling it will not pass,
 *  or neither for a source whose length is not known; `digest` may wait for `put-commit`. */
export interface ArtifactsPutBeginInputR4 {
  name: string; mediaType: string; size?: number; maxSize?: number; digest?: string;
  accept?: (typeof ARTIFACTS_ACCEPT_LINK | typeof ARTIFACTS_ACCEPT_PARTS)[];
}
/** How the bytes of an upload in parts go (SPEC 13.23.5 **Size and part size**). With a declared `size`,
 *  every part but the last holds `partSize` bytes. With `maxSize`, or neither, the uploader picks each
 *  part's length: every part but the highest-numbered holds `minPartSize` to `maxPartSize` bytes, and the
 *  highest-numbered 1 to `maxPartSize`. `expiresAt` is the upload's staging deadline as of the reply,
 *  `endsAt` its end. */
export type ArtifactsPartsPlan =
  | { partSize: number; maxParts: number; expiresAt: string; endsAt: string }
  | { minPartSize: number; maxPartSize: number; maxParts: number; expiresAt: string; endsAt: string };
/** Exactly one of `upload` and `parts` is present on a direct store; neither on any other store. */
export interface ArtifactsPutBeginOutputR4 { uploadId: string; upload?: ArtifactsLinkR4; parts?: ArtifactsPartsPlan }
export interface ArtifactsPutPartInput { uploadId: string; part: number; sha256: string; length: number }
export interface ArtifactsPutPartOutput { upload: ArtifactsLinkR4 }
export interface ArtifactsPutCommitInputR4 { uploadId: string; digest?: string; size?: number }
/** How the store checked the bytes: their whole SHA-256, or each part's. `partSize` is present when the
 *  upload declared `size`, and absent when part lengths vary. `partsDigest` covers each part's length and
 *  SHA-256 (`artifactPartsDigest`). */
export type ArtifactsCheck = { kind: "sha256" } | { kind: "parts"; partSize?: number; parts: number; partsDigest: string };
export interface ArtifactsPutCommitOutputR4 { digest: string; size: number; check: ArtifactsCheck }
export interface ArtifactsFetchBeginInput { digest: string; channel: string }
/** Commit-time store metadata, never the carrying message's claims. */
export interface ArtifactsFetchBeginOutput { name: string; mediaType: string; size: number }
export interface ArtifactsFetchChunkInput { digest: string; channel: string; offset: number; accept?: ArtifactsAccept }
/** Inline bytes: every store at revision 2, and a store without the direct path at revision 3. */
export interface ArtifactsFetchChunkOutput { data: string; complete: boolean }
/** On a store that takes bytes directly: a link for `length` bytes from `offset`. */
export interface ArtifactsFetchChunkLinkOutput { link: ArtifactsLink; length: number; complete: boolean }
/** What `fetch-chunk` may answer at revision 3. */
export type ArtifactsFetchChunkReply = ArtifactsFetchChunkOutput | ArtifactsFetchChunkLinkOutput;
/** `seq` is the chat stream sequence the publish acknowledged (see `multicastWithAck`). */
export interface ArtifactsConfirmAttachInput { digest: string; channel: string; seq: number }
export interface ArtifactsPinInput { digest: string; channel: string }

const closed = (required: string[], properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required, properties });
const PUT_BEGIN_INPUT = closed(["name", "mediaType", "size", "digest"], { name: NAME, mediaType: MEDIA_TYPE, size: SIZE, digest: DIGEST, accept: ACCEPT });
const PUT_BEGIN_OUTPUT = closed(["uploadId"], { uploadId: UPLOAD_ID, upload: LINK });
const PUT_CHUNK_INPUT = closed(["uploadId", "seq", "data"], { uploadId: UPLOAD_ID, seq: SEQ, data: DATA });
const PUT_CHUNK_OUTPUT = closed(["received"], { received: SIZE });
const PUT_COMMIT_INPUT = closed(["uploadId"], { uploadId: UPLOAD_ID });
const PUT_COMMIT_OUTPUT = closed(["digest", "size"], { digest: DIGEST, size: SIZE });

/** Revision 4 sizes and offsets: JSON integers of at most 2^53 - 1 (SPEC 13.23.5 **Sizes past revision 3**). */
const SIZE_R4 = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const MS_TIME = { type: "string", minLength: 1, maxLength: 64 } as const;
const COUNT_R4 = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const;
const ACCEPT_R4 = { type: "array", maxItems: 2, uniqueItems: true, items: { enum: [ARTIFACTS_ACCEPT_LINK, ARTIFACTS_ACCEPT_PARTS] } } as const;
const LINK_R4 = closed(["url", "origin", "headers", "expiresAt"], {
  ...LINK.properties,
  origin: { type: "string", minLength: 1, maxLength: 512, pattern: "^https?://" },
});
const CHECK = {
  oneOf: [
    closed(["kind"], { kind: { const: "sha256" } }),
    closed(["kind", "parts", "partsDigest"], { kind: { const: "parts" }, partSize: SIZE_R4, parts: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, partsDigest: DIGEST }),
  ],
};
/** `size`, or `maxSize`, or neither for a source whose length is not known; never both. */
const PUT_BEGIN_INPUT_R4 = {
  ...closed(["name", "mediaType"], { name: NAME, mediaType: MEDIA_TYPE, size: SIZE_R4, maxSize: SIZE_R4, digest: DIGEST, accept: ACCEPT_R4 }),
  not: { required: ["size", "maxSize"] },
};
const PUT_BEGIN_OUTPUT_R4 = closed(["uploadId"], {
  uploadId: UPLOAD_ID, upload: LINK_R4,
  parts: {
    oneOf: [
      closed(["partSize", "maxParts", "expiresAt", "endsAt"], { partSize: SIZE_R4, maxParts: COUNT_R4, expiresAt: MS_TIME, endsAt: MS_TIME }),
      closed(["minPartSize", "maxPartSize", "maxParts", "expiresAt", "endsAt"], { minPartSize: SIZE_R4, maxPartSize: SIZE_R4, maxParts: COUNT_R4, expiresAt: MS_TIME, endsAt: MS_TIME }),
    ],
  },
});
const PUT_PART_INPUT = closed(["uploadId", "part", "sha256", "length"], {
  uploadId: UPLOAD_ID, part: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, sha256: DIGEST, length: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
});
const PUT_PART_OUTPUT = closed(["upload"], { upload: LINK_R4 });
const PUT_COMMIT_INPUT_R4 = closed(["uploadId"], { uploadId: UPLOAD_ID, digest: DIGEST, size: SIZE_R4 });
const PUT_COMMIT_OUTPUT_R4 = closed(["digest", "size", "check"], { digest: DIGEST, size: SIZE_R4, check: CHECK });

/** The revision 4 put rows (SPEC 13.23.5, drafts): `put-begin` and `put-commit` with their revision 4
 *  schemas, and `put-part`. The served table stays at {@link ARTIFACTS_CONTRACT_REVISION} until a
 *  space moves to revision 4; these rows are what that move serves for the put commands. */
export const ARTIFACTS_PUT_ROWS_R4 = Object.freeze([
  { name: ARTIFACTS_PUT_BEGIN_COMMAND, capability: "artifacts.put", input: PUT_BEGIN_INPUT_R4, output: PUT_BEGIN_OUTPUT_R4, targeted: false },
  { name: ARTIFACTS_PUT_PART_COMMAND, capability: "artifacts.put", input: PUT_PART_INPUT, output: PUT_PART_OUTPUT, targeted: false },
  { name: ARTIFACTS_PUT_COMMIT_COMMAND, capability: "artifacts.put", input: PUT_COMMIT_INPUT_R4, output: PUT_COMMIT_OUTPUT_R4, targeted: false },
]);
/** The compiled revision 4 put pairs, compiled on first access. */
export const ARTIFACTS_PUT_CONTRACTS_R4 = serviceContractTable(ARTIFACTS_PUT_ROWS_R4).contracts;
const FETCH_BEGIN_INPUT = closed(["digest", "channel"], { digest: DIGEST, channel: CHANNEL });
const FETCH_BEGIN_OUTPUT = closed(["name", "mediaType", "size"], { name: NAME, mediaType: MEDIA_TYPE, size: SIZE });
const FETCH_CHUNK_INPUT = closed(["digest", "channel", "offset"], { digest: DIGEST, channel: CHANNEL, offset: OFFSET, accept: ACCEPT });
const FETCH_CHUNK_OUTPUT = {
  oneOf: [
    closed(["data", "complete"], { data: DATA, complete: { type: "boolean" } }),
    closed(["link", "length", "complete"], { link: LINK, length: { type: "integer", minimum: 1, maximum: ARTIFACT_RANGE_MAX }, complete: { type: "boolean" } }),
  ],
};
const CONFIRM_ATTACH_INPUT = closed(["digest", "channel", "seq"], { digest: DIGEST, channel: CHANNEL, seq: SEQ });
const PIN_INPUT = closed(["digest", "channel"], { digest: DIGEST, channel: CHANNEL });
const EMPTY_OUTPUT = closed([], {});

const ROWS = [
  { name: ARTIFACTS_LIST_COMMAND, capability: "artifacts.list", input: LIST_INPUT, output: LIST_OUTPUT, targeted: false },
  { name: ARTIFACTS_PUT_BEGIN_COMMAND, capability: "artifacts.put", input: PUT_BEGIN_INPUT, output: PUT_BEGIN_OUTPUT, targeted: false },
  { name: ARTIFACTS_PUT_CHUNK_COMMAND, capability: "artifacts.put", input: PUT_CHUNK_INPUT, output: PUT_CHUNK_OUTPUT, targeted: false },
  { name: ARTIFACTS_PUT_COMMIT_COMMAND, capability: "artifacts.put", input: PUT_COMMIT_INPUT, output: PUT_COMMIT_OUTPUT, targeted: false },
  { name: ARTIFACTS_FETCH_BEGIN_COMMAND, capability: "artifacts.fetch", input: FETCH_BEGIN_INPUT, output: FETCH_BEGIN_OUTPUT, targeted: false },
  { name: ARTIFACTS_FETCH_CHUNK_COMMAND, capability: "artifacts.fetch", input: FETCH_CHUNK_INPUT, output: FETCH_CHUNK_OUTPUT, targeted: false },
  { name: ARTIFACTS_CONFIRM_ATTACH_COMMAND, capability: "artifacts.attach", input: CONFIRM_ATTACH_INPUT, output: EMPTY_OUTPUT, targeted: false },
  { name: ARTIFACTS_PIN_COMMAND, capability: "artifacts.pin", input: PIN_INPUT, output: EMPTY_OUTPUT, targeted: false },
];

const TABLE = serviceContractTable(ROWS);

/** The compiled input/output pair per command, compiled on first access. */
export const ARTIFACTS_CONTRACTS = TABLE.contracts;

/** Every contract artifact the endpoint publishes to the contract store at registration. */
export const artifactsContractArtifactValues = TABLE.artifactValues;

/** The command names this revision serves: the rows the `artifacts` capability token grants. */
export const ARTIFACTS_COMMANDS: readonly string[] = Object.freeze(ROWS.map((row) => row.name));

/** The cluster document for the served commands: all eight, at {@link ARTIFACTS_CONTRACT_REVISION}. */
export function artifactsClusterDocument(): ClusterDocument {
  return buildClusterDocument(ARTIFACTS_CLUSTER_URN, ARTIFACTS_CONTRACT_REVISION, ROWS);
}

/** The document's two digests: the root artifact and the closure manifest the service spec names. */
export function artifactsClusterArtifacts(): { document: ClusterDocument; rootDigest: string; manifest: ContractClosureManifest; closureDigest: string } {
  return buildClusterArtifacts(artifactsClusterDocument());
}
