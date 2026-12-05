/**
 * One S3 client per role, each confined before any network call to the operations and prefixes of
 * its row. Mutating clients make exactly one attempt per call: the daemon retries, and
 * runs its guard before every send, so the SDK never resends behind it. Every failure leaves as a
 * {@link S3StoreError}: never a raw SDK error, a URL, a header value or a key.
 */
import {
  CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client,
} from "@aws-sdk/client-s3";
import type { S3Config, S3Credentials, S3Role } from "./config.js";

/** A named store failure. `status` and `s3Code` are what the store answered, when it answered. */
export class S3StoreError extends Error {
  constructor(readonly op: string, readonly status: number | undefined, readonly s3Code: string | undefined, readonly ambiguous: boolean) {
    super(`artifact-store-s3: ${op} failed${status !== undefined ? ` (HTTP ${status}${s3Code ? `, ${s3Code}` : ""})` : ambiguous ? " (no answer)" : ""}`);
    this.name = "S3StoreError";
  }
}

type Op = "PutObject" | "GetObject" | "HeadObject" | "CopyObject" | "DeleteObject" | "ListObjectsV2";

/** What each role may do, and under which prefixes. `source` is a copy's source prefix. */
interface RoleRow { ops: readonly Op[]; prefixes: readonly string[]; source?: readonly string[]; mutating: boolean }

/** An operation a role made, for the smoke's isolation cell. */
export interface RoleCall { role: S3Role; op: Op; key: string }

export class RoleClients {
  private readonly clients = new Map<S3Role, S3Client>();
  /** Every call each role made, when recording is on (the smoke turns it on). */
  readonly calls: RoleCall[] = [];
  recording = false;

  constructor(private readonly config: S3Config, credentials: S3Credentials, private readonly rows: Record<S3Role, RoleRow>) {
    for (const role of Object.keys(rows) as S3Role[]) {
      const c = credentials[role];
      this.clients.set(role, new S3Client({
        region: config.region,
        ...(config.endpoint ? { endpoint: config.endpoint } : {}),
        forcePathStyle: config.forcePathStyle,
        credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, ...(c.sessionToken ? { sessionToken: c.sessionToken } : {}) },
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
        maxAttempts: rows[role].mutating ? 1 : 3,
      }));
    }
  }

  get bucket(): string { return this.config.bucket; }

  /** The role's client for presigning only. The signature is local; nothing is sent. */
  signer(role: "uploadSigner" | "downloadSigner"): S3Client { return this.clients.get(role)!; }

  /** Refuse, before any network call, an operation or key outside the role's row. */
  private allow(role: S3Role, op: Op, key: string, sourceKey?: string): void {
    const row = this.rows[role];
    const under = (k: string, prefixes: readonly string[]) => prefixes.some((p) => k.startsWith(p));
    if (!row.ops.includes(op) || !under(key, row.prefixes) || (sourceKey !== undefined && !under(sourceKey, row.source ?? [])))
      throw new Error(`artifact-store-s3: the ${role} role may not ${op} there`);
    if (this.recording) this.calls.push({ role, op, key });
  }

  /** Run one operation for `role`, with the confinement and the error mapping. */
  async send<T>(role: S3Role, op: Op, key: string, build: (bucket: string) => object, sourceKey?: string): Promise<T> {
    this.allow(role, op, key, sourceKey);
    const client = this.clients.get(role)!;
    const command = build(this.config.bucket);
    try {
      return await client.send(command as never) as T;
    } catch (e) {
      throw mapError(op, e);
    }
  }

  static commands = { PutObjectCommand, GetObjectCommand, HeadObjectCommand, CopyObjectCommand, DeleteObjectCommand, ListObjectsV2Command };

  destroy(): void { for (const c of this.clients.values()) c.destroy(); }
}

/** An SDK failure as a named error. Only the status, the S3 error code and the operation survive. */
export function mapError(op: string, e: unknown): S3StoreError {
  const meta = (e as { $metadata?: { httpStatusCode?: number } })?.$metadata;
  const status = typeof meta?.httpStatusCode === "number" ? meta.httpStatusCode : undefined;
  const rawCode = (e as { name?: unknown; Code?: unknown })?.Code ?? (e as { name?: unknown })?.name;
  const s3Code = typeof rawCode === "string" && /^[A-Za-z]{1,64}$/.test(rawCode) ? rawCode : undefined;
  return new S3StoreError(op, status, s3Code, status === undefined);
}

/** The role rows for one space segment. */
export function roleRows(space: string): Record<S3Role, RoleRow> {
  const staging = `staging/${space}/`, objects = `objects/${space}/`;
  return {
    uploadSigner: { ops: ["PutObject"], prefixes: [staging], mutating: true },
    downloadSigner: { ops: ["GetObject"], prefixes: [objects], mutating: false },
    verifier: { ops: ["HeadObject", "ListObjectsV2"], prefixes: [staging, objects], mutating: false },
    promoter: { ops: ["CopyObject"], prefixes: [objects], source: [staging], mutating: true },
    sweeper: { ops: ["ListObjectsV2", "DeleteObject"], prefixes: [staging, objects], mutating: true },
  };
}
