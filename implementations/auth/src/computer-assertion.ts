import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { compactVerify, createRemoteJWKSet, calculateJwkThumbprint, customFetch, decodeProtectedHeader, errors, importJWK } from "jose";
import { assertLifecycleToken, isAccountNkey, isCredentialTransportUrl } from "@cotal-ai/core";
import { readLocalRecordSource } from "@cotal-ai/workspace";

const ENDPOINT = "ai.cotal.machine";
const TTL = 300;
const PROOF_TTL = 30;
const JWKS_COOLDOWN_MS = 1000;
const JWT = /^[\w-]+\.[\w-]+\.[\w-]+$/;
const KEY_HASH = /^[\w-]{43}$/;
const now = () => Math.floor(Date.now() / 1000);
const hash = (value: string) => createHash("sha256").update(value).digest("base64url");
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, limit: number): value is string => typeof value === "string" && value.length > 0 && value.length <= limit;
const compact = (value: string, limit: number) => value.length <= limit && JWT.test(value);
const parse = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));

export const computerAssertionRefusals = {
  "computer-assertion-unsupported": [422, "This space has no computer assertion key configured."],
  "computer-assertion-invalid": [401, "The computer assertion is not valid."],
  "computer-assertion-unknown-key": [401, "The computer assertion names an unknown signing key."],
  "computer-assertion-bad-signature": [401, "The computer assertion signature did not verify."],
  "computer-assertion-expired": [401, "The computer assertion has expired."],
  "computer-assertion-mismatch": [403, "The computer assertion does not match this computer and service instance."],
  "computer-possession-invalid": [401, "The request did not prove possession of the registered computer key."],
  "computer-assertion-required": [403, "This machine-status instance requires its computer assertion."],
  unavailable: [503, "The space could not read the computer assertion key set."],
} as const;

type Reason = keyof typeof computerAssertionRefusals;
export class ComputerAssertionRefusal extends Error {
  constructor(readonly reason: Reason) { super(computerAssertionRefusals[reason][1]); }
}

function pinnedKeys(url: URL) {
  let nextAttempt = 0;
  return createRemoteJWKSet(url, { cacheMaxAge: TTL * 1000, cooldownDuration: JWKS_COOLDOWN_MS, timeoutDuration: 3000,
    async [customFetch](input, init) {
      const started = performance.now();
      if (started < nextAttempt) return refuse("unavailable");
      nextAttempt = started + JWKS_COOLDOWN_MS;
      return fetch(input, init);
    } });
}
const refuse = (reason: Reason): never => { throw new ComputerAssertionRefusal(reason); };

interface Coordinates { idpIssuer: string; subject: string; space: string; accountPublicKey: string; endpoint: string; instanceId: string }
export interface VerifiedComputerAssertion { computerId: string; registrationId: number; jkt: string; expiresAt: number }
interface AssertionPin { issuer: string; jwksUri: string; keys: ReturnType<typeof createRemoteJWKSet>; publicAuthorityUrls: string[] }

function publicAuthorityUrls(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("invalid public authority URL list");
  return [...new Set(value.map((item: unknown) => {
    if (!text(item, 2048) || /[\s*]|%2a/i.test(item)) throw new Error("invalid public authority URL");
    const url = new URL(item);
    if (!isCredentialTransportUrl(url) || url.username || url.password || item.includes("?") || item.includes("#")
      || !url.pathname.endsWith("/service-endpoint-authority")) throw new Error("invalid public authority URL");
    return url.href;
  }))].sort();
}

/** A verifier belongs to one auth context. Its key resolver cannot outlive a change of pin. */
export function computerAssertionVerifier(stateDir: string) {
  let cache: AssertionPin | undefined;
  function pin() {
    try {
      const bytes = readLocalRecordSource(join(stateDir, "computer-assertion.json"), 4096, true);
      if (!bytes) { cache = undefined; return undefined; }
      const raw = parse(bytes);
      if (!object(raw) || Object.keys(raw).some(key => !["issuer", "jwksUri", "publicAuthorityUrls"].includes(key))
        || !text(raw.issuer, 1024) || !text(raw.jwksUri, 2048))
        throw new Error("invalid pin");
      const url = new URL(raw.jwksUri), issuer = new URL(raw.issuer);
      if (!isCredentialTransportUrl(url) || !isCredentialTransportUrl(issuer) || url.username || url.password || url.hash
        || issuer.username || issuer.password || issuer.hash || issuer.search) throw new Error("invalid pin URL");
      const targets = publicAuthorityUrls(raw.publicAuthorityUrls);
      const prior = cache?.issuer === raw.issuer && cache.jwksUri === raw.jwksUri ? cache : undefined;
      if (prior && prior.publicAuthorityUrls.join("\n") === targets.join("\n")) return prior;
      cache = { issuer: raw.issuer, jwksUri: raw.jwksUri, keys: prior?.keys ?? pinnedKeys(url), publicAuthorityUrls: targets };
      return cache;
    } catch { cache = undefined; return refuse("unavailable"); }
  }
  return {
    configured: () => pin() !== undefined,
    async verify(token: string, expected: Coordinates) {
      const pinned = pin() ?? refuse("computer-assertion-unsupported");
      if (!compact(token, 4096)) return refuse("computer-assertion-invalid");
      let header: ReturnType<typeof decodeProtectedHeader>;
      try { header = decodeProtectedHeader(token); } catch { return refuse("computer-assertion-invalid"); }
      if (header.alg !== "EdDSA" || header.typ !== "cotal-computer-assertion+jwt" || !text(header.kid, 128)
        || Object.keys(header).sort().join(",") !== "alg,kid,typ") return refuse("computer-assertion-invalid");
      let bytes: Uint8Array;
      try { bytes = (await compactVerify(token, pinned.keys, { algorithms: ["EdDSA"] })).payload; }
      catch (error) {
        if (error instanceof errors.JWKSNoMatchingKey) return refuse("computer-assertion-unknown-key");
        if (error instanceof errors.JWSSignatureVerificationFailed) return refuse("computer-assertion-bad-signature");
        if (error instanceof errors.JWSInvalid) return refuse("computer-assertion-invalid");
        return refuse("unavailable");
      }
      if (pin() !== pinned) return refuse("unavailable");
      return { evidence: assertionClaims(bytes, pinned.issuer, expected), publicAuthorityUrls: pinned.publicAuthorityUrls, current: () => pin() === pinned };
    },
  };
}

function assertionClaims(bytes: Uint8Array, issuer: string, expected: Coordinates): VerifiedComputerAssertion {
  let p: unknown;
  try { p = parse(bytes); } catch { return refuse("computer-assertion-invalid"); }
  if (!object(p) || p.iss !== issuer || p.aud !== ENDPOINT || !text(p.sub, 512) || !text(p.idp_iss, 1024) || !text(p.jti, 128)
    || typeof p.iat !== "number" || !Number.isSafeInteger(p.iat) || p.iat < 0 || p.iat > now() + 5
    || typeof p.exp !== "number" || !Number.isSafeInteger(p.exp) || p.exp <= p.iat || p.exp - p.iat > TTL
    || !text(p.computer_id, 36) || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(p.computer_id)
    || typeof p.registration_id !== "number" || !Number.isSafeInteger(p.registration_id) || p.registration_id < 1
    || !object(p.cnf) || Object.keys(p.cnf).join("") !== "jkt" || typeof p.cnf.jkt !== "string" || !KEY_HASH.test(p.cnf.jkt)
    || typeof p.account_public_key !== "string" || !isAccountNkey(p.account_public_key) || typeof p.instance_id !== "string")
    return refuse("computer-assertion-invalid");
  try { assertLifecycleToken(p.instance_id, "instanceId"); } catch { return refuse("computer-assertion-invalid"); }
  if (p.exp <= now()) return refuse("computer-assertion-expired");
  if (p.idp_iss !== expected.idpIssuer || p.sub !== expected.subject || p.space !== expected.space || p.account_public_key !== expected.accountPublicKey
    || p.endpoint !== ENDPOINT || expected.endpoint !== ENDPOINT || p.instance_id !== expected.instanceId) return refuse("computer-assertion-mismatch");
  return { computerId: p.computer_id, registrationId: p.registration_id, jkt: p.cnf.jkt, expiresAt: p.exp };
}

/** The challenge is consumed synchronously, before any admission side effect. A different process
 * does not recognize it and therefore cannot admit a replay. */
export function computerPossessionChallenges() {
  const pending = new Map<string, { scope: string; expiresAt: number }>();
  return {
    issue(scope: string): string {
      for (const [nonce, row] of pending) if (row.expiresAt <= now()) pending.delete(nonce);
      if (pending.size >= 1024) return refuse("unavailable");
      const nonce = randomBytes(24).toString("base64url");
      pending.set(nonce, { scope: hash(scope), expiresAt: now() + PROOF_TTL });
      return nonce;
    },
    consume(nonce: string, scope: string): boolean {
      const row = pending.get(nonce);
      if (!row || row.scope !== hash(scope) || row.expiresAt <= now()) return false;
      return pending.delete(nonce);
    },
  };
}

export async function verifyComputerPossession(proof: string, token: string, targets: readonly string[], jkt: string): Promise<{ htu: string; nonce?: string }> {
  if (!compact(proof, 4096)) return refuse("computer-possession-invalid");
  try {
    const h = decodeProtectedHeader(proof), jwk = h.jwk;
    if (h.alg !== "EdDSA" || h.typ !== "dpop+jwt" || Object.keys(h).sort().join(",") !== "alg,jwk,typ"
      || !jwk || Object.keys(jwk).sort().join(",") !== "crv,kty,x" || jwk.kty !== "OKP" || jwk.crv !== "Ed25519"
      || typeof jwk.x !== "string" || !KEY_HASH.test(jwk.x) || await calculateJwkThumbprint(jwk) !== jkt) return refuse("computer-possession-invalid");
    const { payload } = await compactVerify(proof, await importJWK(jwk, "EdDSA"), { algorithms: ["EdDSA"] });
    const p = parse(payload);
    if (!object(p) || !text(p.jti, 128) || p.htm !== "POST" || typeof p.htu !== "string" || !targets.includes(p.htu) || p.ath !== hash(token)
      || typeof p.iat !== "number" || !Number.isSafeInteger(p.iat) || p.iat > now() + 5 || p.iat <= now() - PROOF_TTL
      || (p.nonce !== undefined && !text(p.nonce, 128))) return refuse("computer-possession-invalid");
    return { htu: p.htu, nonce: p.nonce };
  } catch { return refuse("computer-possession-invalid"); }
}
