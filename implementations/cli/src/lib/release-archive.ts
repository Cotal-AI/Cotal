import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

export function releaseArchiveMetadata(json: string, name: string, version: string): Record<string, unknown> & {
  dist: { tarball: string; integrity: string };
} {
  try {
    const payload: unknown = JSON.parse(json);
    const parsed: unknown = Array.isArray(payload) && payload.length === 1 ? payload[0] : payload;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    const meta = parsed as Record<string, unknown>;
    if (meta.name !== name || meta.version !== version) throw new Error();
    const dist = meta.dist as { tarball?: unknown; integrity?: unknown } | undefined;
    if (typeof dist?.tarball !== "string" || !dist.tarball || typeof dist.integrity !== "string" || !dist.integrity) throw new Error();
    return { ...meta, dist: { tarball: dist.tarball, integrity: dist.integrity } };
  } catch {
    throw new Error(`metadata for ${name}@${version} is incomplete or invalid`);
  }
}

/** Use npm's strongest supported SRI digest (SHA-1 is the legacy last choice), never a weaker digest in a multi-hash value. */
export function archiveDigests(integrity: string): { algorithm: string; digest: string }[] {
  const hashes = integrity.trim().split(/\s+/).flatMap(value => {
    const match = /^(sha512|sha384|sha256|sha1)-([A-Za-z0-9+/]+={0,2})(?:\?\S*)?$/.exec(value);
    return match ? [{ algorithm: match[1]!, digest: match[2]! }] : [];
  });
  const algorithm = ["sha512", "sha384", "sha256", "sha1"].find(name => hashes.some(hash => hash.algorithm === name));
  return hashes.filter(candidate => candidate.algorithm === algorithm);
}

export async function archiveMatchesIntegrity(path: string, digests: ReturnType<typeof archiveDigests>): Promise<boolean> {
  if (!digests.length) return false;
  const hash = createHash(digests[0]!.algorithm);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  const digest = hash.digest("base64");
  return digests.some(candidate => candidate.digest === digest);
}
