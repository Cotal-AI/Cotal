/**
 * Read-only user-auth backup seams. These functions only load and validate existing provider
 * state: no ensure/load-or-create helper is used anywhere in this file.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { decode, type Account } from "@nats-io/jwt";
import { fromCurveSeed, fromSeed } from "@nats-io/nkeys";
import { EpEnvelopeError, parseOptionalRootExpiresAt, type AuthTrustFingerprint, type RetainedAgentAuthority, type SecretStore } from "@cotal-ai/core";
import { credRowKey, parseLedgerRow } from "./credential-ledger.js";
import { readLifecycleHeadForOperation, registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";
import { chatSessionAliasPresent } from "./chat-session-row.js";
import { findManagedActor, ledgerAuthorizeAgentExchange, loadActorLedger } from "./ledger.js";
import { readRevocationTombstone } from "./managed-revocations.js";
import {
  loadCalloutAuth,
  loadIssuer,
  loadOwnerSecret,
  loadPinnedIdp,
  loadServiceKeys,
  spaceIssuer,
} from "./store.js";

export const USER_AUTH_TRUST_SCHEME = "cotal-user-auth-trust/v1:sha256";

const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const sortedUnique = (values: string[]): string[] => [...new Set(values)].sort();
const compareCodeUnits = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const commitment = (domain: string, value: string | Uint8Array): string =>
  sha256(Buffer.concat([Buffer.from(`${domain}\0`), Buffer.from(value)]));

function requireState<T>(value: T | undefined, where: string, what: string): T {
  if (value === undefined)
    throw new Error(`user-auth trust state ${where} is missing ${what} - restore the existing state; continuity reads never generate replacements`);
  return value;
}

/**
 * Canonical non-secret commitment to every user-auth input that determines principal identity or
 * standing authority. Secrets are represented only by public keys or domain-separated hashes;
 * timestamps and labels are excluded because they grant no authority. Set-like lists and ledger
 * rows are sorted so filesystem order and harmless list ordering cannot perturb the result. This
 * is the provider-local component: the CLI must compose its generic broker root-chain input
 * separately rather than this package rediscovering workspace auth files outside `dir`.
 * SECRET kinds read through the caller-composed `store`; the IdP pin and ledger stay under `dir`.
 */
export async function userAuthTrustFingerprint(store: SecretStore, dir: string, space: string): Promise<AuthTrustFingerprint> {
  if (!space) throw new Error("user-auth trust fingerprint needs a space");
  const inStore = `for space "${space}"`;
  const keys = requireState(await loadServiceKeys(store, space), inStore, "the data-account identity");
  const callout = requireState(await loadCalloutAuth(store, space), inStore, "the callout account");
  const ownerSecret = requireState(await loadOwnerSecret(store, space), inStore, "the owner-derivation secret");
  const idp = requireState(loadPinnedIdp(dir), `under ${dir}`, "the IdP pin");
  const issuer = requireState(await loadIssuer(store, space), inStore, "the bearer issuer");
  if (issuer.issuer !== spaceIssuer(space))
    throw new Error(`user-auth trust state ${inStore} belongs to issuer "${issuer.issuer}", not space "${space}"`);

  const publicFromSeed = (seed: string): string => {
    const pair = fromSeed(new TextEncoder().encode(seed));
    try {
      return pair.getPublicKey();
    } finally {
      pair.clear();
    }
  };
  const dataSigningPub = publicFromSeed(keys.dataAccount.signingSeed);
  const calloutAccountPub = publicFromSeed(callout.account.seed);
  const calloutSigningPub = publicFromSeed(callout.account.signingSeed);
  const curvePair = fromCurveSeed(new TextEncoder().encode(callout.xkey.seed));
  let calloutXkeyPub: string;
  try {
    calloutXkeyPub = curvePair.getPublicKey();
  } finally {
    curvePair.clear();
  }
  if (calloutAccountPub !== callout.account.pub || calloutSigningPub !== callout.account.signingPub || calloutXkeyPub !== callout.xkey.pub)
    throw new Error(`user-auth trust state ${inStore} has a callout seed/public-key mismatch`);

  const accountClaims = decode<Account>(callout.account.jwt);
  const external = accountClaims.nats.authorization;
  const signingKeys = accountClaims.nats.signing_keys ?? [];
  if (accountClaims.sub !== callout.account.pub || signingKeys.length !== 1 || signingKeys[0] !== callout.account.signingPub ||
      external?.allowed_accounts?.length !== 1 || external.allowed_accounts[0] !== keys.dataAccount.pub ||
      external.auth_users?.length !== 1 || external.xkey !== callout.xkey.pub)
    throw new Error(`user-auth trust state ${inStore} has a callout account JWT that does not match its account, signer, xkey, or data-account binding`);
  const ledger = loadActorLedger(dir)
    .map((row) => ({
      kind: row.kind,
      owner: row.owner,
      actor: row.actor,
      scope: sortedUnique(row.scope),
      allowSubscribe: sortedUnique(row.allowSubscribe),
      allowPublish: sortedUnique(row.allowPublish),
      role: row.role ?? null,
      parent: row.parent ?? null,
      tokenHash: row.kind === "managed-agent" ? row.tokenHash! : null,
    }))
    .sort((a, b) => compareCodeUnits(`${a.kind}\0${a.owner}\0${a.actor}`, `${b.kind}\0${b.owner}\0${b.actor}`));
  const issuerKeys = issuer.jwks().keys
    .map((key) => ({
      kty: key.kty ?? null,
      crv: key.crv ?? null,
      x: key.x ?? null,
      kid: key.kid ?? null,
      alg: key.alg ?? null,
      use: key.use ?? null,
    }))
    .sort((a, b) => compareCodeUnits(String(a.kid), String(b.kid)));
  const canonical = {
    space,
    account: {
      dataPub: keys.dataAccount.pub,
      dataSigningPub,
      calloutPub: calloutAccountPub,
      calloutSigningPub,
      calloutXkeyPub,
      calloutAccountJwt: commitment("cotal-callout-account-jwt/v1", callout.account.jwt),
      calloutAccountSeed: commitment("cotal-callout-account-seed/v1", callout.account.seed),
      calloutSigningSeed: commitment("cotal-callout-signing-seed/v1", callout.account.signingSeed),
      calloutXkeySeed: commitment("cotal-callout-xkey-seed/v1", callout.xkey.seed),
      calloutCreds: commitment("cotal-callout-service-creds/v1", callout.calloutCreds),
      sentinelCreds: commitment("cotal-callout-sentinel-creds/v1", callout.sentinelCreds),
    },
    ownerSecret: commitment("cotal-owner-secret/v1", ownerSecret),
    idp: { url: idp.url, issuer: idp.issuer, audience: idp.audience, jwksUri: idp.jwksUri, ...(idp.dmReaderAudience !== undefined ? { dmReaderAudience: idp.dmReaderAudience } : {}) },
    issuer: { issuer: issuer.issuer, activeKid: issuer.activeKid(), keys: issuerKeys },
    ledger,
  };
  return {
    scheme: USER_AUTH_TRUST_SCHEME,
    value: sha256(`${USER_AUTH_TRUST_SCHEME}\0${JSON.stringify(canonical)}`),
  };
}

function sameSecret(a: string, b: string): boolean {
  const ah = Buffer.from(sha256(a), "hex");
  const bh = Buffer.from(sha256(b), "hex");
  return timingSafeEqual(ah, bh);
}

/** Why this lifecycle is over, when its ledger says so without a contradiction. A chat alias, a row
 *  that still names the lifecycle and an unreadable entry leave it unanswered. */
function retainedAgentEnd(dir: string, owner: string, actor: string, lifecycleUid: string): "replaced" | "revoked" | undefined {
  try {
    if (chatSessionAliasPresent(dir, owner, actor)) return undefined;
    const row = findManagedActor(dir, owner, actor);
    if (row) return row.lifecycleUid && row.lifecycleUid !== lifecycleUid ? "replaced" : undefined;
    return readRevocationTombstone(dir, owner, actor, lifecycleUid) ? "revoked" : undefined;
  } catch {
    return undefined;
  }
}

/** Validate retained managed-agent material without writing or minting anything. */
export async function validateRetainedManagedAgent(input: {
  store: SecretStore;
  dir: string;
  space: string;
  owner: string;
  actor: string;
  actorToken: string;
  sentinelCreds: string;
  /** The incarnation the caller holds. One that is over refuses as `expired`, before its token is compared. */
  lifecycleUid?: string;
  /** When set, the answer carries that incarnation's current root expiry. No root row leaves it absent. */
  registry?: LifecycleRegistry;
  /** A root expiry the caller already read. Ignored when `registry` is set. */
  rootExpiresAt?: number;
}): Promise<RetainedAgentAuthority> {
  const issuer = requireState(await loadIssuer(input.store, input.space), `for space "${input.space}"`, "the bearer issuer");
  if (issuer.issuer !== spaceIssuer(input.space))
    throw new Error(`retained user-auth state belongs to issuer "${issuer.issuer}", not space "${input.space}"`);
  const callout = requireState(await loadCalloutAuth(input.store, input.space), `for space "${input.space}"`, "the callout account");
  if (!sameSecret(input.sentinelCreds, callout.sentinelCreds))
    throw new Error(`retained sentinel credential for ${input.owner}.${input.actor} does not match space "${input.space}"`);

  const end = input.lifecycleUid === undefined ? undefined : retainedAgentEnd(input.dir, input.owner, input.actor, input.lifecycleUid);
  if (end) throw new EpEnvelopeError("expired", `the retained agent grant was ${end}`, undefined, "not-executed");

  // This checks the token hash in constant time and re-walks the current delegation envelope.
  const row = ledgerAuthorizeAgentExchange(input.dir, input.owner, input.actor, input.actorToken);
  if (!row.lifecycleUid)
    throw new Error(`retained agent ${input.owner}.${input.actor} has no lifecycleUid on its current ledger row; re-grant it (bearers are lifecycle-bound from v0.4)`);
  // A live row paired with a revoke tombstone (or an unreadable tombstone) is a contradiction and refuses untyped rather than
  // admitting the revoked lifecycle. The caller's token matched the live row, so it may hear which records are at odds.
  let removal: string | undefined;
  try {
    if (readRevocationTombstone(input.dir, row.owner, row.actor, row.lifecycleUid) !== undefined) removal = "also has a removal record for that lifecycle";
  } catch {
    removal = "can't read its removal record for that lifecycle";
  }
  if (removal)
    throw new Error(`retained agent ${row.owner}.${row.actor} is refused: the space has a live grant for it and ${removal} - respawn it (\`cotal spawn\`) to give it a new lifecycle`);
  const rootExpiresAt = input.registry !== undefined
    ? await readRetainedRootExpiresAt(input.registry, { owner: row.owner, actor: row.actor, lifecycleUid: row.lifecycleUid })
    : parseOptionalRootExpiresAt(input.rootExpiresAt, "retained agent authority");
  return {
    owner: row.owner,
    actor: row.actor,
    lifecycleUid: row.lifecycleUid,
    ...(row.channelProfile === undefined ? {} : { channelProfile: row.channelProfile }),
    scope: [...row.scope],
    allowSubscribe: [...row.allowSubscribe],
    allowPublish: [...row.allowPublish],
    ...(row.role ? { role: row.role } : {}),
    ...(row.parent ? { parent: row.parent } : {}),
    ...(rootExpiresAt !== undefined ? { rootExpiresAt } : {}),
  };
}

/** Read the expiry of this incarnation's stamped root without minting a credential. */
export async function readRetainedRootExpiresAt(
  registry: LifecycleRegistry,
  args: { owner: string; actor: string; lifecycleUid: string },
): Promise<number | undefined> {
  const head = await readLifecycleHeadForOperation(registry, args.owner, args.actor);
  const credentialId = head?.mapping.state === "active" && head.mapping.lifecycleUid === args.lifecycleUid
    ? head.mapping.currentCredentialId
    : undefined;
  if (credentialId === undefined) return undefined;
  const { authKv } = registryStores(registry);
  const key = credRowKey(args.lifecycleUid, credentialId);
  const entry = await authKv.get(key);
  if (entry?.operation !== "PUT")
    throw new EpEnvelopeError("internal", `the retained lifecycle head names root credential ${key}, but its row is unavailable`);
  const row = parseLedgerRow(entry.value, key);
  if (row.holderPrincipal !== `${args.owner}.${args.actor}` || row.sourceChain.length !== 1 || row.sourceChain[0] !== "root")
    throw new EpEnvelopeError("internal", `retained root credential ${key} does not match the lifecycle head`);
  if (row.state !== "active")
    throw new EpEnvelopeError("permission-denied", `retained root credential ${key} is ${row.state}`);
  return parseOptionalRootExpiresAt(row.exp, "retained root credential");
}
