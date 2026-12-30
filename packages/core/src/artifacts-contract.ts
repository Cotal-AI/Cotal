/**
 * The `artifacts` endpoint's wire contract (artifact plane 5.1; endpoint name a draft). The delivery
 * daemon serves it. Every command is untargeted and ephemeral. An agent may send a request only when it
 * was minted with a capability token for it: `artifacts` for every command, `artifacts-read` for
 * `fetch-begin` and `fetch-chunk` (both in endpoint-grants.ts). No baseline credential carries these rows. The commands still authorize each call against the caller's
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
 *
 * Revision 4 bounds a size and an offset only as whole numbers: how large a file may be is the store's to say.
 *
 * Revision 5 adds `share` and `unshare`: one file for one agent's lifecycle, for a direct message. The caller
 * names the share with a `ref` of its own, and `fetch-begin` and `fetch-chunk` take that `ref` in place of a
 * channel.
 *
 * Revision 6 lets `fetch-begin` take the digest alone, for a caller that was told of a file sent to it but not of
 * its `ref`. The answer then names the `ref`, and `fetch-chunk` is asked with that.
 */
import { ARTIFACT_PART_KIND } from "./artifact.js";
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
export const ARTIFACTS_SHARE_COMMAND = "share";
export const ARTIFACTS_UNSHARE_COMMAND = "unshare";

/** The largest upload that the server holds in its own memory until the commit. It is also the largest artifact
 *  on a store that takes bytes directly and does not declare its own limit (`ArtifactStoreDirect.maxObjectBytes`),
 *  and on one that takes no upload block by block (`ArtifactStoreSpace.uploads`). */
export const ARTIFACT_MAX_BYTES = 256 * 1024 * 1024;
/** Concurrent staged uploads one caller lifecycle may hold. */
export const ARTIFACT_MAX_STAGED_UPLOADS = 4;
/** Bytes one caller lifecycle may hold staged in the server's memory across its uploads, charged at `put-begin`. */
export const ARTIFACT_MAX_STAGED_BYTES = 512 * 1024 * 1024;
/** How long an attachment lives unless pinned (plan section 7). */
export const ARTIFACT_ATTACHMENT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** How long a commit's reservation protects its bytes from the sweep while its confirm is pending. */
export const ARTIFACT_RESERVATION_TTL_MS = 24 * 60 * 60 * 1000;
/** How long a begun, uncommitted upload is held before it is dropped. */
export const ARTIFACT_STAGE_TTL_MS = 60 * 60 * 1000;
/** The slowest upload to a direct store that is waited for, in bytes a second. */
const DIRECT_UPLOAD_MIN_RATE = 256 * 1024;
/** How long sending `size` bytes to a direct store may take. */
export const artifactSendMs = (size: number): number => Math.ceil(size / DIRECT_UPLOAD_MIN_RATE) * 1000;
/** The largest raw chunk one `put-chunk` or `fetch-chunk` carries, before fitting it to the broker. */
export const ARTIFACT_CHUNK_MAX = 128 * 1024;

/** The most rows one `list` page carries. A page is also cut short to fit a broker message. */
export const ARTIFACTS_LIST_PAGE_LIMIT = 100;

/** The contract revision this module publishes. */
export const ARTIFACTS_CONTRACT_REVISION = 6;
/** What a revision 3 caller may say it can do: take a short-lived link instead of inline bytes. */
export const ARTIFACTS_ACCEPT_LINK = "link";
/** The largest range one direct `fetch-chunk` link covers. */
export const ARTIFACT_RANGE_MAX = 8 * 1024 * 1024;
/** The longest a store link may stay usable for starting a request. */
export const ARTIFACT_LINK_MAX_TTL_SECONDS = 300;
/** The longest a download link may, on a store that can end a link then and tells its time (`ArtifactStoreDirect.now`). */
export const ARTIFACT_DOWNLOAD_LINK_TTL_SECONDS = 30;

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
/** Any size a store may take: the limit is the store's, and `put-begin` answers it. */
const SIZE = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const OFFSET = SIZE;
/** The ref of a share, which its caller draws at random. */
const REF = { type: "string", pattern: "^[0-9a-f]{32}$" } as const;
/** An `artifact` part that opens a file for one agent (SPEC section 5), for the output schema of a command that
 *  answers its caller with a file. `giveArtifact` returns such a part. */
export const ARTIFACT_PART_SCHEMA = deepFreeze({
  type: "object",
  additionalProperties: false,
  required: ["kind", "name", "mediaType", "digest", "size", "ref"],
  properties: { kind: { const: ARTIFACT_PART_KIND }, name: NAME, mediaType: MEDIA_TYPE, digest: DIGEST, size: SIZE, ref: REF },
} as const);
/** A copy, frozen with everything in it: the values it is built from stay as they are for the other schemas. */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  return Object.freeze(Array.isArray(value) ? value.map(deepFreeze) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deepFreeze(v)]))) as T;
}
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
/** Where a fetch reads: a channel the file is attached in, or a share by its ref (revision 5). */
export type ArtifactsFetchFrom = { channel: string } | { ref: string };
/** With neither a channel nor a ref (revision 6): the open share of the digest, for the calling lifecycle, that lapses last. */
export type ArtifactsFetchBeginInput = { digest: string } & (ArtifactsFetchFrom | { channel?: undefined; ref?: undefined });
/** Commit-time store metadata, never the carrying message's claims. `ref` is there only when the request named the
 *  digest alone: the share that was found, which `fetch-chunk` is then asked with. */
export interface ArtifactsFetchBeginOutput { name: string; mediaType: string; size: number; ref?: string }
export type ArtifactsFetchChunkInput = { digest: string; offset: number; accept?: ArtifactsAccept } & ArtifactsFetchFrom;
/** Inline bytes: every store at revision 2, and a store without the direct path at revision 3. */
export interface ArtifactsFetchChunkOutput { data: string; complete: boolean }
/** On a store that takes bytes directly: a link for `length` bytes from `offset`. */
export interface ArtifactsFetchChunkLinkOutput { link: ArtifactsLink; length: number; complete: boolean }
/** What `fetch-chunk` may answer at revision 3. */
export type ArtifactsFetchChunkReply = ArtifactsFetchChunkOutput | ArtifactsFetchChunkLinkOutput;
/** `seq` is the chat stream sequence the publish acknowledged (see `multicastWithAck`). */
export interface ArtifactsConfirmAttachInput { digest: string; channel: string; seq: number }
export interface ArtifactsPinInput { digest: string; channel: string }
/** One agent as it runs now: a later lifecycle of it is another recipient. With `lifecycleUid` the share is made
 *  only while that one runs; without it, for the one that runs when the server reads the recipient's row. */
export interface ArtifactsShareRecipient { owner: string; actor: string; lifecycleUid?: string }
/** `ref` is 32 lowercase hex digits the caller draws at random for this share and no other. With `digest` it names
 *  the share, so a call repeated because its answer was lost makes no second one while the record of the first is
 *  kept, and it opens the file for the recipient and the sharing lifecycle only. */
export interface ArtifactsShareInput { ref: string; digest: string; to: ArtifactsShareRecipient }
/** When the share lapses, in epoch milliseconds. */
export interface ArtifactsShareOutput { expiresAt: number }
export interface ArtifactsUnshareInput { digest: string; ref: string }

const closed = (required: string[], properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required, properties });
const PUT_BEGIN_INPUT = closed(["name", "mediaType", "size", "digest"], { name: NAME, mediaType: MEDIA_TYPE, size: SIZE, digest: DIGEST, accept: ACCEPT });
const PUT_BEGIN_OUTPUT = closed(["uploadId"], { uploadId: UPLOAD_ID, upload: LINK });
const PUT_CHUNK_INPUT = closed(["uploadId", "seq", "data"], { uploadId: UPLOAD_ID, seq: SEQ, data: DATA });
const PUT_CHUNK_OUTPUT = closed(["received"], { received: SIZE });
const PUT_COMMIT_INPUT = closed(["uploadId"], { uploadId: UPLOAD_ID });
const PUT_COMMIT_OUTPUT = closed(["digest", "size"], { digest: DIGEST, size: SIZE });
const FETCH_BEGIN_INPUT = {
  oneOf: [
    closed(["digest", "channel"], { digest: DIGEST, channel: CHANNEL }),
    closed(["digest", "ref"], { digest: DIGEST, ref: REF }),
    closed(["digest"], { digest: DIGEST }),
  ],
};
const FETCH_BEGIN_OUTPUT = closed(["name", "mediaType", "size"], { name: NAME, mediaType: MEDIA_TYPE, size: SIZE, ref: REF });
const FETCH_CHUNK_INPUT = {
  oneOf: [
    closed(["digest", "channel", "offset"], { digest: DIGEST, channel: CHANNEL, offset: OFFSET, accept: ACCEPT }),
    closed(["digest", "ref", "offset"], { digest: DIGEST, ref: REF, offset: OFFSET, accept: ACCEPT }),
  ],
};
const FETCH_CHUNK_OUTPUT = {
  oneOf: [
    closed(["data", "complete"], { data: DATA, complete: { type: "boolean" } }),
    closed(["link", "length", "complete"], { link: LINK, length: { type: "integer", minimum: 1, maximum: ARTIFACT_RANGE_MAX }, complete: { type: "boolean" } }),
  ],
};
const CONFIRM_ATTACH_INPUT = closed(["digest", "channel", "seq"], { digest: DIGEST, channel: CHANNEL, seq: SEQ });
const PIN_INPUT = closed(["digest", "channel"], { digest: DIGEST, channel: CHANNEL });
/** One owner or actor token (SPEC 3), and one lifecycle token (SPEC 13.1). */
const PRINCIPAL_TOKEN = { type: "string", minLength: 1, maxLength: 256, pattern: "^[A-Za-z0-9_]+$" } as const;
const LIFECYCLE = { type: "string", pattern: "^[a-z0-9]{26,32}$" } as const;
const EPOCH_MS = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const SHARE_INPUT = closed(["ref", "digest", "to"], {
  ref: REF, digest: DIGEST,
  to: closed(["owner", "actor"], { owner: PRINCIPAL_TOKEN, actor: PRINCIPAL_TOKEN, lifecycleUid: LIFECYCLE }),
});
const SHARE_OUTPUT = closed(["expiresAt"], { expiresAt: EPOCH_MS });
const UNSHARE_INPUT = closed(["digest", "ref"], { digest: DIGEST, ref: REF });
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
  { name: ARTIFACTS_SHARE_COMMAND, capability: "artifacts.share", input: SHARE_INPUT, output: SHARE_OUTPUT, targeted: false },
  { name: ARTIFACTS_UNSHARE_COMMAND, capability: "artifacts.share", input: UNSHARE_INPUT, output: EMPTY_OUTPUT, targeted: false },
];

const TABLE = serviceContractTable(ROWS);

/** The compiled input/output pair per command, compiled on first access. */
export const ARTIFACTS_CONTRACTS = TABLE.contracts;

/** Every contract artifact the endpoint publishes to the contract store at registration. */
export const artifactsContractArtifactValues = TABLE.artifactValues;

/** The command names this revision serves: the rows the `artifacts` capability token grants. */
export const ARTIFACTS_COMMANDS: readonly string[] = Object.freeze(ROWS.map((row) => row.name));

/** The cluster document for the served commands: all of them, at {@link ARTIFACTS_CONTRACT_REVISION}. */
export function artifactsClusterDocument(): ClusterDocument {
  return buildClusterDocument(ARTIFACTS_CLUSTER_URN, ARTIFACTS_CONTRACT_REVISION, ROWS);
}

/** The document's two digests: the root artifact and the closure manifest the service spec names. */
export function artifactsClusterArtifacts(): { document: ClusterDocument; rootDigest: string; manifest: ContractClosureManifest; closureDigest: string } {
  return buildClusterArtifacts(artifactsClusterDocument());
}
