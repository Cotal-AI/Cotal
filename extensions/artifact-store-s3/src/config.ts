/**
 * The two material entries an `s3` binding reads beside the space's artifacts endpoint material:
 * `s3-config.json` (where the bucket is) and `s3-credentials.json` (one key pair per role). A value
 * is never echoed in a refusal.
 */
import { createHash } from "node:crypto";
import { ARTIFACT_LINK_MAX_TTL_SECONDS } from "@cotal-ai/core";

export const S3_CONFIG_KIND = "s3-config.json";
export const S3_CREDENTIALS_KIND = "s3-credentials.json";

/** Each role signs or calls only the operations of its row. */
export const S3_ROLES = ["uploadSigner", "downloadSigner", "verifier", "promoter", "sweeper"] as const;
export type S3Role = (typeof S3_ROLES)[number];

export interface S3Config {
  endpoint?: string;
  region: string;
  bucket: string;
  forcePathStyle: boolean;
  linkTtlSeconds: number;
  /** SHA-256 of the normalized endpoint, region and bucket. */
  configId: string;
}

export interface S3RoleCredentials { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
export type S3Credentials = Record<S3Role, S3RoleCredentials>;

/** Reads one material entry by kind. Bound by the daemon to this space's artifacts material. */
export type S3MaterialReader = (kind: typeof S3_CONFIG_KIND | typeof S3_CREDENTIALS_KIND) => Promise<string | undefined>;

const refuse = (what: string): Error => new Error(`artifact-store-s3: ${what}; nothing was started`);

function parse(raw: string | undefined, kind: string): Record<string, unknown> {
  if (raw === undefined) throw refuse(`the space has no ${kind}`);
  let v: unknown;
  try { v = JSON.parse(raw); } catch { throw refuse(`${kind} is not JSON`); }
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw refuse(`${kind} is not an object`);
  return v as Record<string, unknown>;
}

const str = (o: Record<string, unknown>, key: string, kind: string, optional = false): string | undefined => {
  const v = o[key];
  if (v === undefined && optional) return undefined;
  if (typeof v !== "string" || v.length === 0 || v.length > 2048) throw refuse(`${kind} has no valid "${key}"`);
  return v;
};

export function parseS3Config(raw: string | undefined): S3Config {
  const o = parse(raw, S3_CONFIG_KIND);
  const allowed = new Set(["endpoint", "region", "bucket", "forcePathStyle", "linkTtlSeconds"]);
  const unknown = Object.keys(o).filter((k) => !allowed.has(k)).length;
  if (unknown > 0) throw refuse(`${S3_CONFIG_KIND} has ${unknown} unknown key${unknown === 1 ? "" : "s"}`);
  const endpoint = str(o, "endpoint", S3_CONFIG_KIND, true);
  if (endpoint !== undefined) {
    let u: URL;
    try { u = new URL(endpoint); } catch { throw refuse(`${S3_CONFIG_KIND} "endpoint" is not a URL`); }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw refuse(`${S3_CONFIG_KIND} "endpoint" is not http or https`);
    if (u.username || u.password || u.search || u.hash || (u.pathname !== "" && u.pathname !== "/")) throw refuse(`${S3_CONFIG_KIND} "endpoint" carries more than a host`);
  }
  const region = str(o, "region", S3_CONFIG_KIND)!;
  const bucket = str(o, "bucket", S3_CONFIG_KIND)!;
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw refuse(`${S3_CONFIG_KIND} "bucket" is not a bucket name`);
  const forcePathStyle = o.forcePathStyle === undefined ? false : o.forcePathStyle;
  if (typeof forcePathStyle !== "boolean") throw refuse(`${S3_CONFIG_KIND} "forcePathStyle" is not a boolean`);
  const ttl = o.linkTtlSeconds === undefined ? ARTIFACT_LINK_MAX_TTL_SECONDS : o.linkTtlSeconds;
  if (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < 1 || ttl > ARTIFACT_LINK_MAX_TTL_SECONDS)
    throw refuse(`${S3_CONFIG_KIND} "linkTtlSeconds" is not an integer from 1 to ${ARTIFACT_LINK_MAX_TTL_SECONDS}`);
  const normalized = JSON.stringify({ endpoint: endpoint ? new URL(endpoint).origin : "", region, bucket });
  const configId = createHash("sha256").update(normalized).digest("hex");
  return { ...(endpoint ? { endpoint: new URL(endpoint).origin } : {}), region, bucket, forcePathStyle, linkTtlSeconds: ttl, configId };
}

export function parseS3Credentials(raw: string | undefined): S3Credentials {
  const o = parse(raw, S3_CREDENTIALS_KIND);
  const unknown = Object.keys(o).filter((k) => !(S3_ROLES as readonly string[]).includes(k)).length;
  if (unknown > 0) throw refuse(`${S3_CREDENTIALS_KIND} has ${unknown} unknown role${unknown === 1 ? "" : "s"}`);
  const out = {} as S3Credentials;
  for (const role of S3_ROLES) {
    const r = o[role];
    if (r === null || typeof r !== "object" || Array.isArray(r)) throw refuse(`${S3_CREDENTIALS_KIND} has no "${role}"`);
    const rr = r as Record<string, unknown>;
    const accessKeyId = str(rr, "accessKeyId", `${S3_CREDENTIALS_KIND} "${role}"`)!;
    const secretAccessKey = str(rr, "secretAccessKey", `${S3_CREDENTIALS_KIND} "${role}"`)!;
    const sessionToken = str(rr, "sessionToken", `${S3_CREDENTIALS_KIND} "${role}"`, true);
    out[role] = { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
  }
  return out;
}

/** Each role's state in a credentials entry, without throwing: what `show` prints. A role is
 *  `present` only when it parses as {@link parseS3Credentials} would take it. */
export function inspectS3Credentials(raw: string | undefined): { roles: Record<S3Role, "present" | "absent" | "does not parse">; credentials?: "absent" | "does not parse" } {
  const roles = Object.fromEntries(S3_ROLES.map((r) => [r, "absent"])) as Record<S3Role, "present" | "absent" | "does not parse">;
  if (raw === undefined) return { roles, credentials: "absent" };
  let o: Record<string, unknown>;
  try { o = parse(raw, S3_CREDENTIALS_KIND); } catch { return { roles, credentials: "does not parse" }; }
  const unknown = Object.keys(o).some((k) => !(S3_ROLES as readonly string[]).includes(k));
  for (const role of S3_ROLES) {
    const r = o[role];
    if (r === undefined) continue;
    try {
      if (r === null || typeof r !== "object" || Array.isArray(r)) throw new Error();
      const rr = r as Record<string, unknown>;
      str(rr, "accessKeyId", S3_CREDENTIALS_KIND); str(rr, "secretAccessKey", S3_CREDENTIALS_KIND); str(rr, "sessionToken", S3_CREDENTIALS_KIND, true);
      roles[role] = "present";
    } catch { roles[role] = "does not parse"; }
  }
  return unknown ? { roles, credentials: "does not parse" } : { roles };
}
