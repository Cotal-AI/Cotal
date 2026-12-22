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
 *
 * Revision 4 adds attachments addressed to one peer: an attachment attempt, carried by a direct
 * message or a Session turn. `attach-begin` opens one for a digest the caller holds, `attach-accept`
 * makes it readable on a statement a trusted attester signed, `attach-cancel` withdraws it and
 * `attach-state` tells its sender what became of it. `fetch-begin` and `fetch-chunk` take `{attempt}`
 * in place of `{digest, channel}`, and only the attempt's two ends may read it. Channel attachments
 * are unchanged.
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
export const ARTIFACTS_ATTACH_BEGIN_COMMAND = "attach-begin";
export const ARTIFACTS_ATTACH_ACCEPT_COMMAND = "attach-accept";
export const ARTIFACTS_ATTACH_CANCEL_COMMAND = "attach-cancel";
export const ARTIFACTS_ATTACH_STATE_COMMAND = "attach-state";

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
export const ARTIFACTS_CONTRACT_REVISION = 4;
/** What a revision 3 caller may say it can do: take a short-lived link instead of inline bytes. */
export const ARTIFACTS_ACCEPT_LINK = "link";
/** The largest range one direct `fetch-chunk` link covers. */
export const ARTIFACT_RANGE_MAX = 8 * 1024 * 1024;
/** The longest a store link may stay usable for starting a request. */
export const ARTIFACT_LINK_MAX_TTL_SECONDS = 300;

/** How long an attachment attempt waits for its acceptance before it lapses. */
export const ARTIFACT_ATTEMPT_PENDING_TTL_MS = 24 * 60 * 60 * 1000;
/** How long an accepted attempt stays readable to its two ends. */
export const ARTIFACT_ATTEMPT_ACCEPTED_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** The pending attempts one sender lifecycle may hold at once. */
export const ARTIFACT_ATTEMPT_MAX_PENDING = 64;
/** The open attempts, pending or accepted and not lapsed, one sender lifecycle may hold at once. */
export const ARTIFACT_ATTEMPT_MAX_OPEN = 4096;
/** The most attempt ids one `attach-state` call names. */
export const ARTIFACT_ATTEMPT_STATE_MAX_IDS = 64;
/** The part kind a direct message or turn names an attempt by. It carries the attempt id only: no
 *  name, media type, size, digest, link or preview. */
export const ARTIFACT_ATTACHMENT_PART_KIND = "ai.cotal.attachment";
/** The detail kind of an `attach-begin` refused because the space trusts no attester for the scope. */
export const ARTIFACTS_ATTESTER_ABSENT_DETAIL = "ai.cotal.artifacts.attester-absent";
/** The detail kind of an `attach-begin` with a `reply` scope, refused because the space cannot attest
 *  the request a reply answers. A reply attempt's recipient is taken only from such an attestation,
 *  never from the endpoint's arguments, so without one no reply attempt is admitted. */
export const ARTIFACTS_REQUEST_BINDING_ABSENT_DETAIL = "ai.cotal.artifacts.request-binding-absent";
/** The one refusal of every attempt read the caller is not entitled to, whether or not the attempt
 *  exists. */
export const ARTIFACTS_ATTEMPT_FETCH_REFUSAL = "fetch: not authorized for that attempt";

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

/** One end of an attempt: a principal and the lifecycle the attempt binds. A successor lifecycle of
 *  the same principal is not this end. */
export interface ArtifactAttemptEnd { owner: string; actor: string; lifecycleUid: string }
/** What carries an attempt: a direct message, or a Session turn queued by the process `runtimeId`. */
export type ArtifactAttemptScope = { dm: Record<string, never> } | { turn: { runtimeId: string } };
/** The attester role each scope's acceptance needs. */
export type ArtifactAttesterRole = "dm-send" | "turn-admit";
/** A command's output for the caller of one request: the answering instance, and the attestation of
 *  the request it answers. The recipient comes from the attestation alone. */
export interface ArtifactReplyScope { reply: { endpoint: string; instanceId: string; command: string; request: Record<string, unknown> } }
/** `to` is sent with a `dm` or `turn` scope, and never with a `reply` scope. */
export type ArtifactsAttachBeginInput =
  | { digest: string; to: ArtifactAttemptEnd; scope: ArtifactAttemptScope }
  | { digest: string; scope: ArtifactReplyScope };
export interface ArtifactsAttachBeginOutput { attemptId: string }
/** A hosted sender's statement that the broker stored one direct message carrying the attempt. */
export interface ArtifactDmAcceptStatement {
  v: 1; type: "dm-accept"; attemptId: string; space: string; from: ArtifactAttemptEnd; to: ArtifactAttemptEnd;
  addressFence: { lifecycleUid: string; sequence: number }; seq: number; messageId: string; messageDigest: string; ts: number;
  signer: { keyId: string }; sig: string;
}
/** A hosting Manager's statement that the seat's process queued the turn carrying the attempt. */
export interface ArtifactTurnAdmitStatement {
  v: 1; type: "turn-admit"; attemptId: string; space: string; from: ArtifactAttemptEnd; to: ArtifactAttemptEnd;
  runtimeId: string; turnId: string; host: { id: string; instanceId: string; epoch: number }; turnDigest: string; ts: number;
  signer: { keyId: string }; sig: string;
}
export type ArtifactAttemptStatement = ArtifactDmAcceptStatement | ArtifactTurnAdmitStatement;
export interface ArtifactsAttachAcceptInput { attemptId: string; statement: ArtifactAttemptStatement }
export interface ArtifactsAttachCancelInput { attemptId: string }
export interface ArtifactsAttachStateInput { attemptIds: string[] }
/** An attempt's state as its sender sees it; `refused` for every id the caller did not open. */
export type ArtifactAttemptState = "pending" | "accepted" | "cancelled" | "lapsed" | "refused";
export interface ArtifactsAttachStateOutput { states: ArtifactAttemptState[] }
/** `fetch-begin` and `fetch-chunk` by attempt: only its two ends may read it. */
export interface ArtifactsFetchAttemptBeginInput { attempt: string }
export interface ArtifactsFetchAttemptBeginOutput extends ArtifactsFetchBeginOutput { digest: string }
export interface ArtifactsFetchAttemptChunkInput { attempt: string; offset: number; accept?: ArtifactsAccept }

const closed = (required: string[], properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required, properties });
const PUT_BEGIN_INPUT = closed(["name", "mediaType", "size", "digest"], { name: NAME, mediaType: MEDIA_TYPE, size: SIZE, digest: DIGEST, accept: ACCEPT });
const PUT_BEGIN_OUTPUT = closed(["uploadId"], { uploadId: UPLOAD_ID, upload: LINK });
const PUT_CHUNK_INPUT = closed(["uploadId", "seq", "data"], { uploadId: UPLOAD_ID, seq: SEQ, data: DATA });
const PUT_CHUNK_OUTPUT = closed(["received"], { received: SIZE });
const PUT_COMMIT_INPUT = closed(["uploadId"], { uploadId: UPLOAD_ID });
const PUT_COMMIT_OUTPUT = closed(["digest", "size"], { digest: DIGEST, size: SIZE });
/** An attempt id: 128 random bits in unpadded base64url. */
const ATTEMPT_ID = { type: "string", pattern: "^[A-Za-z0-9_-]{22}$" } as const;
const FETCH_BEGIN_INPUT = {
  oneOf: [
    closed(["digest", "channel"], { digest: DIGEST, channel: CHANNEL }),
    closed(["attempt"], { attempt: ATTEMPT_ID }),
  ],
};
const FETCH_BEGIN_OUTPUT = closed(["name", "mediaType", "size"], { name: NAME, mediaType: MEDIA_TYPE, size: SIZE, digest: DIGEST });
const FETCH_CHUNK_INPUT = {
  oneOf: [
    closed(["digest", "channel", "offset"], { digest: DIGEST, channel: CHANNEL, offset: OFFSET, accept: ACCEPT }),
    closed(["attempt", "offset"], { attempt: ATTEMPT_ID, offset: OFFSET, accept: ACCEPT }),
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
const EMPTY_OUTPUT = closed([], {});

const PRINCIPAL_TOKEN = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_]+$" } as const;
const LIFECYCLE = { type: "string", pattern: "^[a-z0-9]{26,32}$" } as const;
const END = closed(["owner", "actor", "lifecycleUid"], { owner: PRINCIPAL_TOKEN, actor: PRINCIPAL_TOKEN, lifecycleUid: LIFECYCLE });
const TOKEN_TEXT = { type: "string", minLength: 1, maxLength: 256, pattern: "^[A-Za-z0-9_.:-]+$" } as const;
const SCOPE = {
  oneOf: [
    closed(["dm"], { dm: closed([], {}) }),
    closed(["turn"], { turn: closed(["runtimeId"], { runtimeId: TOKEN_TEXT }) }),
  ],
};
const TS = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const SIG = { type: "string", pattern: "^[A-Za-z0-9_-]{86}$" } as const;
const SIGNER = closed(["keyId"], { keyId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_-]+$" } });
const STATEMENT_COMMON = { v: { const: 1 }, attemptId: ATTEMPT_ID, space: { type: "string", minLength: 1, maxLength: 256 }, from: END, to: END, ts: TS, signer: SIGNER, sig: SIG };
/** A hosting Manager's `turn-admit` statement, as `admit-turn` answers it and `attach-accept` takes it. */
export const ARTIFACT_TURN_ADMIT_STATEMENT_SCHEMA = closed(["v", "type", "attemptId", "space", "from", "to", "runtimeId", "turnId", "host", "turnDigest", "ts", "signer", "sig"], {
  ...STATEMENT_COMMON, type: { const: "turn-admit" },
  runtimeId: TOKEN_TEXT, turnId: TOKEN_TEXT,
  host: closed(["id", "instanceId", "epoch"], { id: TOKEN_TEXT, instanceId: TOKEN_TEXT, epoch: SEQ }),
  turnDigest: DIGEST,
});
const STATEMENT = {
  oneOf: [
    closed(["v", "type", "attemptId", "space", "from", "to", "addressFence", "seq", "messageId", "messageDigest", "ts", "signer", "sig"], {
      ...STATEMENT_COMMON, type: { const: "dm-accept" },
      addressFence: closed(["lifecycleUid", "sequence"], { lifecycleUid: LIFECYCLE, sequence: SEQ }),
      seq: SEQ, messageId: TOKEN_TEXT, messageDigest: DIGEST,
    }),
    ARTIFACT_TURN_ADMIT_STATEMENT_SCHEMA,
  ],
};
const ATTEMPT_STATE = { enum: ["pending", "accepted", "cancelled", "lapsed", "refused"] } as const;
const REPLY_SCOPE = closed(["reply"], {
  reply: closed(["endpoint", "instanceId", "command", "request"], {
    endpoint: TOKEN_TEXT, instanceId: TOKEN_TEXT, command: TOKEN_TEXT, request: { type: "object", maxProperties: 32 },
  }),
});
const ATTACH_BEGIN_INPUT = {
  oneOf: [
    closed(["digest", "to", "scope"], { digest: DIGEST, to: END, scope: SCOPE }),
    closed(["digest", "scope"], { digest: DIGEST, scope: REPLY_SCOPE }),
  ],
};
const ATTACH_BEGIN_OUTPUT = closed(["attemptId"], { attemptId: ATTEMPT_ID });
const ATTACH_ACCEPT_INPUT = closed(["attemptId", "statement"], { attemptId: ATTEMPT_ID, statement: STATEMENT });
const ATTACH_CANCEL_INPUT = closed(["attemptId"], { attemptId: ATTEMPT_ID });
const ATTACH_STATE_INPUT = closed(["attemptIds"], { attemptIds: { type: "array", minItems: 1, maxItems: ARTIFACT_ATTEMPT_STATE_MAX_IDS, items: ATTEMPT_ID } });
const ATTACH_STATE_OUTPUT = closed(["states"], { states: { type: "array", maxItems: ARTIFACT_ATTEMPT_STATE_MAX_IDS, items: ATTEMPT_STATE } });

const ROWS = [
  { name: ARTIFACTS_LIST_COMMAND, capability: "artifacts.list", input: LIST_INPUT, output: LIST_OUTPUT, targeted: false },
  { name: ARTIFACTS_PUT_BEGIN_COMMAND, capability: "artifacts.put", input: PUT_BEGIN_INPUT, output: PUT_BEGIN_OUTPUT, targeted: false },
  { name: ARTIFACTS_PUT_CHUNK_COMMAND, capability: "artifacts.put", input: PUT_CHUNK_INPUT, output: PUT_CHUNK_OUTPUT, targeted: false },
  { name: ARTIFACTS_PUT_COMMIT_COMMAND, capability: "artifacts.put", input: PUT_COMMIT_INPUT, output: PUT_COMMIT_OUTPUT, targeted: false },
  { name: ARTIFACTS_FETCH_BEGIN_COMMAND, capability: "artifacts.fetch", input: FETCH_BEGIN_INPUT, output: FETCH_BEGIN_OUTPUT, targeted: false },
  { name: ARTIFACTS_FETCH_CHUNK_COMMAND, capability: "artifacts.fetch", input: FETCH_CHUNK_INPUT, output: FETCH_CHUNK_OUTPUT, targeted: false },
  { name: ARTIFACTS_CONFIRM_ATTACH_COMMAND, capability: "artifacts.attach", input: CONFIRM_ATTACH_INPUT, output: EMPTY_OUTPUT, targeted: false },
  { name: ARTIFACTS_PIN_COMMAND, capability: "artifacts.pin", input: PIN_INPUT, output: EMPTY_OUTPUT, targeted: false },
  { name: ARTIFACTS_ATTACH_BEGIN_COMMAND, capability: "artifacts.attach", input: ATTACH_BEGIN_INPUT, output: ATTACH_BEGIN_OUTPUT, targeted: false },
  { name: ARTIFACTS_ATTACH_ACCEPT_COMMAND, capability: "artifacts.attach", input: ATTACH_ACCEPT_INPUT, output: EMPTY_OUTPUT, targeted: false },
  { name: ARTIFACTS_ATTACH_CANCEL_COMMAND, capability: "artifacts.attach", input: ATTACH_CANCEL_INPUT, output: EMPTY_OUTPUT, targeted: false },
  { name: ARTIFACTS_ATTACH_STATE_COMMAND, capability: "artifacts.attach", input: ATTACH_STATE_INPUT, output: ATTACH_STATE_OUTPUT, targeted: false },
];

const TABLE = serviceContractTable(ROWS);

/** The compiled input/output pair per command, compiled on first access. */
export const ARTIFACTS_CONTRACTS = TABLE.contracts;

/** Every contract artifact the endpoint publishes to the contract store at registration. */
export const artifactsContractArtifactValues = TABLE.artifactValues;

/** The command names this revision serves: the rows the `artifacts` capability token grants. */
export const ARTIFACTS_COMMANDS: readonly string[] = Object.freeze(ROWS.map((row) => row.name));

/** The cluster document for the served commands: all twelve, at {@link ARTIFACTS_CONTRACT_REVISION}. */
export function artifactsClusterDocument(): ClusterDocument {
  return buildClusterDocument(ARTIFACTS_CLUSTER_URN, ARTIFACTS_CONTRACT_REVISION, ROWS);
}

/** The document's two digests: the root artifact and the closure manifest the service spec names. */
export function artifactsClusterArtifacts(): { document: ClusterDocument; rootDigest: string; manifest: ContractClosureManifest; closureDigest: string } {
  return buildClusterArtifacts(artifactsClusterDocument());
}
