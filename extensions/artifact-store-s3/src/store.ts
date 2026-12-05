/**
 * The `s3` artifact store's direct facet over any S3-compatible service (SPEC 13.23, revision 3). It
 * signs links and makes S3 calls. It holds no broker connection and never sees the daemon's index: the
 * daemon decides every authorization, owns the digest mapping, and calls this facet only for bytes.
 */
import { randomBytes } from "node:crypto";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  ARTIFACT_RANGE_MAX, type ArtifactStoreDated, type ArtifactStoreDirect, type ArtifactStoreDirectAt, type ArtifactStoreGuard,
  type ArtifactStoreLink, type ArtifactStoredObject,
} from "@cotal-ai/core";
import { RoleClients, S3StoreError, mapError, roleRows } from "./clients.js";
import type { S3Config, S3Credentials } from "./config.js";
import {
  checksumToDigest, copySource, digestToChecksum, durableKey, objectsPrefix, parseDurableKey, parseStageKey, proofDurableKey,
  proofObjectsPrefix, proofStageKey, proofStagingPrefix, spaceSegment, stageKey, stagingPrefix,
} from "./keys.js";

/** The headers every durable copy carries, whatever the uploader sent. */
export const SAFE_METADATA = {
  contentType: "application/octet-stream",
  contentDisposition: "attachment",
  cacheControl: "private, no-store",
} as const;

const { PutObjectCommand, GetObjectCommand, HeadObjectCommand, CopyObjectCommand, DeleteObjectCommand, ListObjectsV2Command } = RoleClients.commands;

interface HeadOutput {
  ContentLength?: number; ChecksumSHA256?: string; ChecksumType?: string; ETag?: string; ContentType?: string;
  ContentDisposition?: string; CacheControl?: string; ContentEncoding?: string; TagCount?: number;
}

export class S3DirectStore implements ArtifactStoreDirect {
  readonly linkTtlSeconds: number;
  readonly configId: string;
  private readonly space: string;
  /** Exact-key LIST is the absence check when the verifier's HEAD cannot prove a 404 (set by the proof). */
  private absenceByList = false;

  constructor(readonly config: S3Config, credentials: S3Credentials, spaceName: string, readonly clients = new RoleClients(config, credentials, roleRows(spaceSegment(spaceName)))) {
    this.linkTtlSeconds = config.linkTtlSeconds;
    this.configId = config.configId;
    this.space = spaceSegment(spaceName);
  }

  at(generation: string): ArtifactStoreDirectAt {
    const self = this;
    const space = this.space;
    const stagePrefix = stagingPrefix(space, generation), durablePrefix = objectsPrefix(space, generation);
    return {
      uploadLink: (uploadId, digest, size) => self.uploadLinkFor(stageKey(space, generation, uploadId), digest, size),
      staged: (uploadId) => self.head(stageKey(space, generation, uploadId)),
      durable: (digest, uploadId) => self.head(durableKey(space, generation, digest, uploadId)),
      copy: (uploadId, digest, etag, guard) => self.copy(stageKey(space, generation, uploadId), durableKey(space, generation, digest, uploadId), etag, guard),
      rangeLink: (digest, uploadId, offset, length) => self.rangeLinkFor(durableKey(space, generation, digest, uploadId), offset, length),
      removeStaged: (uploadId, guard) => self.remove(stageKey(space, generation, uploadId), guard),
      removeDurable: (digest, uploadId, guard) => self.remove(durableKey(space, generation, digest, uploadId), guard),
      async inventory() {
        const staged: ArtifactStoreDated<string>[] = [];
        for (const o of await self.list(stagePrefix)) {
          const id = parseStageKey(stagePrefix, o.key);
          if (id !== undefined) staged.push({ key: id, lastModifiedMs: o.lastModifiedMs });
        }
        const durable: ArtifactStoreDated<{ digest: string; uploadId: string }>[] = [];
        for (const o of await self.list(durablePrefix)) {
          const k = parseDurableKey(durablePrefix, o.key);
          if (k !== undefined) durable.push({ key: k, lastModifiedMs: o.lastModifiedMs });
        }
        return { staged, durable };
      },
    };
  }

  /** A PUT link with the SHA-256, the length, create-only and the content type signed in. The SDK by
   *  default moves the checksum into the query string, where one store then took other bytes, so it is
   *  kept a signed header, and the link's signed headers are asserted before it leaves. */
  async uploadLinkFor(key: string, digest: string, size: number, ttlSeconds = this.linkTtlSeconds): Promise<ArtifactStoreLink> {
    const checksum = digestToChecksum(digest);
    const url = await getSignedUrl(this.clients.signer("uploadSigner"), new PutObjectCommand({
      Bucket: this.clients.bucket, Key: key, ChecksumSHA256: checksum, ContentLength: size, IfNoneMatch: "*", ContentType: SAFE_METADATA.contentType,
    }), { expiresIn: ttlSeconds, unhoistableHeaders: new Set(["x-amz-checksum-sha256"]), signableHeaders: new Set(["content-type", "content-length", "if-none-match"]) });
    assertSigned(url, ["x-amz-checksum-sha256", "content-length", "if-none-match", "content-type"]);
    return {
      url,
      headers: { "x-amz-checksum-sha256": checksum, "content-length": String(size), "if-none-match": "*", "content-type": SAFE_METADATA.contentType },
      expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
    };
  }

  /** A GET link for one closed range. Signed locally; nothing is sent. */
  async rangeLinkFor(key: string, offset: number, length: number): Promise<ArtifactStoreLink> {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > ARTIFACT_RANGE_MAX)
      throw new Error("artifact-store-s3: the range is out of bounds");
    const range = `bytes=${offset}-${offset + length - 1}`;
    const url = await getSignedUrl(this.clients.signer("downloadSigner"), new GetObjectCommand({ Bucket: this.clients.bucket, Key: key, Range: range }),
      { expiresIn: this.linkTtlSeconds, signableHeaders: new Set(["range"]) });
    assertSigned(url, ["range"]);
    return { url, headers: { range }, expiresAt: new Date(Date.now() + this.linkTtlSeconds * 1000).toISOString() };
  }

  /** The store's own account of one key. "absent" only on a proven absence: a 404, or an empty
   *  exact-key LIST when the proof found HEAD cannot answer 404. */
  async head(key: string): Promise<ArtifactStoredObject | "absent"> {
    let h: HeadOutput;
    try {
      h = await this.clients.send<HeadOutput>("verifier", "HeadObject", key, (Bucket) => new HeadObjectCommand({ Bucket, Key: key, ChecksumMode: "ENABLED" }));
    } catch (e) {
      if (e instanceof S3StoreError && e.status === 404) return "absent";
      if (e instanceof S3StoreError && e.status === 403 && this.absenceByList && await this.listedAbsent(key)) return "absent";
      throw e;
    }
    if (typeof h.ContentLength !== "number" || typeof h.ETag !== "string") throw new S3StoreError("HeadObject", 200, "IncompleteHead", true);
    return {
      size: h.ContentLength,
      ...(h.ChecksumSHA256 !== undefined ? { sha256: checksumToDigest(h.ChecksumSHA256) ?? "invalid" } : {}),
      ...(h.ChecksumType !== undefined ? { checksumType: h.ChecksumType } : {}),
      etag: h.ETag,
      ...(h.ContentType !== undefined ? { contentType: h.ContentType } : {}),
      ...(h.ContentDisposition !== undefined ? { contentDisposition: h.ContentDisposition } : {}),
      ...(h.CacheControl !== undefined ? { cacheControl: h.CacheControl } : {}),
      ...(h.ContentEncoding !== undefined ? { contentEncoding: h.ContentEncoding } : {}),
      tagCount: h.TagCount ?? 0,
    };
  }

  private async listedAbsent(key: string): Promise<boolean> {
    const r = await this.clients.send<{ Contents?: { Key?: string }[] }>("verifier", "ListObjectsV2", key, (Bucket) => new ListObjectsV2Command({ Bucket, Prefix: key, MaxKeys: 1 }));
    return !(r.Contents ?? []).some((c) => c.Key === key);
  }

  /** The store-side copy, conditioned on the verified source, with every uploader-controlled header
   *  replaced and no tags. A result without the copy's ETag is a failure, also inside an HTTP 200. */
  async copy(source: string, dest: string, sourceEtag: string, guard: ArtifactStoreGuard): Promise<void> {
    guard("the store copy");
    const r = await this.clients.send<{ CopyObjectResult?: { ETag?: string } }>("promoter", "CopyObject", dest, (Bucket) => new CopyObjectCommand({
      Bucket, Key: dest, CopySource: copySource(Bucket, source), CopySourceIfMatch: sourceEtag, ChecksumAlgorithm: "SHA256",
      MetadataDirective: "REPLACE", ContentType: SAFE_METADATA.contentType, ContentDisposition: SAFE_METADATA.contentDisposition,
      CacheControl: SAFE_METADATA.cacheControl, TaggingDirective: "REPLACE", Tagging: "",
    }), source);
    if (typeof r?.CopyObjectResult?.ETag !== "string") throw new S3StoreError("CopyObject", 200, "NoCopyResult", true);
  }

  async remove(key: string, guard: ArtifactStoreGuard): Promise<void> {
    guard("the store delete");
    await this.clients.send("sweeper", "DeleteObject", key, (Bucket) => new DeleteObjectCommand({ Bucket, Key: key }));
  }

  /** Every key under `prefix`, with the store's own modification time. */
  async list(prefix: string): Promise<{ key: string; lastModifiedMs: number }[]> {
    const out: { key: string; lastModifiedMs: number }[] = [];
    let token: string | undefined;
    do {
      const r = await this.clients.send<{ Contents?: { Key?: string; LastModified?: Date }[]; IsTruncated?: boolean; NextContinuationToken?: string }>(
        "sweeper", "ListObjectsV2", prefix, (Bucket) => new ListObjectsV2Command({ Bucket, Prefix: prefix, ...(token ? { ContinuationToken: token } : {}) }));
      for (const c of r.Contents ?? []) if (typeof c.Key === "string") out.push({ key: c.Key, lastModifiedMs: c.LastModified instanceof Date ? c.LastModified.getTime() : 0 });
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token);
    return out;
  }

  async sweepProofs(beforeEpochMs: number, guard: ArtifactStoreGuard): Promise<number> {
    let n = 0;
    for (const prefix of [proofStagingPrefix(this.space), proofObjectsPrefix(this.space)])
      for (const o of await this.list(prefix)) if (o.lastModifiedMs < beforeEpochMs) { await this.remove(o.key, guard); n++; }
    return n;
  }

  prove(level: "bind" | "daily", guard: ArtifactStoreGuard): Promise<void> {
    return runProof(this, level, guard);
  }

  /** Used by the proof: switch absence to exact-key LIST. */
  useListForAbsence(): void { this.absenceByList = true; }
  proofKeys(): { stage: string; durable: string } {
    const id = `proof-${randomBytes(16).toString("hex")}`;
    return { stage: proofStageKey(this.space, id), durable: proofDurableKey(this.space, id) };
  }
}

/** Throws unless the presigned URL's `X-Amz-SignedHeaders` names every header in `required`. */
export function assertSigned(url: string, required: readonly string[]): void {
  const signed = (new URL(url).searchParams.get("X-Amz-SignedHeaders") ?? "").split(";");
  for (const h of required) if (!signed.includes(h)) throw new Error(`artifact-store-s3: the link does not sign ${h}`);
}

/** Wrap a raw error from fetch or the SDK into a named error with no URL, header or key. */
export function sanitize(op: string, e: unknown): S3StoreError {
  return e instanceof S3StoreError ? e : mapError(op, e);
}

import { runProof } from "./proof.js";
