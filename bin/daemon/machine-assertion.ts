import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { join } from "node:path";
import { decodeJwt, SignJWT } from "jose";
import { mkSecretDir, writeSecretFileCreateOnly, type ServiceComputerProof } from "@cotal-ai/core";
import { findMesh, readLocalRecordSource } from "@cotal-ai/workspace";
import { signedInMachineAccounts } from "@cotal-ai/auth";
import { accountRecordDir } from "./account-identity.js";
import { readDaemonServiceIdentity } from "./connect.js";

type Account = { issuer: string; sub: string; ownerKey: string };
type Slot = { owner: string; instanceId: string; token: string; issuedAt: number; expiresAt: number; refreshAt: number; key: KeyObject };
const assertions = new Map<string, Map<string, Slot>>();
const supported = new Map<string, Set<string>>();
const removed = new Map<string, Map<string, number>>();
const now = () => Math.floor(Date.now() / 1000);

export class ComputerDeviceKeyError extends Error {
  constructor(file: string, reason: string) { super(`Computer device key at ${JSON.stringify(file)} ${reason}. Restore the original key or repair its access, then check again.`); }
}

function readKey(file: string): KeyObject | undefined {
  let bytes: Buffer | undefined;
  try { bytes = readLocalRecordSource(file, 4096, true); }
  catch { throw new ComputerDeviceKeyError(file, "cannot be read as a private local file"); }
  if (bytes === undefined) return undefined;
  try {
    const key = createPrivateKey({ key: JSON.parse(bytes.toString("utf8")), format: "jwk" });
    if (key.asymmetricKeyType === "ed25519") return key;
  } catch { /* A parser exception can quote private file contents. */ }
  throw new ComputerDeviceKeyError(file, "does not contain a valid Ed25519 private key");
}

function loadKey(home: string, account: Account): KeyObject {
  const dir = accountRecordDir(home, account), file = join(dir, "computer-device-key.json");
  const existing = readKey(file);
  if (existing) return existing;
  const { privateKey } = generateKeyPairSync("ed25519");
  try {
    mkSecretDir(dir);
    writeSecretFileCreateOnly(file, JSON.stringify(privateKey.export({ format: "jwk" })));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const winner = readKey(file);
      if (winner) return winner;
    }
    throw new ComputerDeviceKeyError(file, "could not be created securely");
  }
  return privateKey;
}

function sign(key: KeyObject, method: "POST" | "PUT", url: string, nonce?: string, assertion?: string) {
  const jwk = createPublicKey(key).export({ format: "jwk" });
  const htu = new URL(url); htu.hash = ""; htu.search = "";
  return new SignJWT({ htm: method, htu: htu.href, ...(nonce ? { nonce } : {}),
    ...(assertion ? { ath: createHash("sha256").update(assertion, "ascii").digest("base64url") } : {}) })
    .setProtectedHeader({ alg: "EdDSA", typ: "dpop+jwt", jwk }).setIssuedAt().setJti(randomUUID()).sign(key);
}

export function noteMachineAssertionSupport(home: string, space: string, enabled: boolean): void {
  const set = supported.get(home) ?? new Set<string>();
  if (enabled) set.add(space); else set.delete(space);
  supported.set(home, set);
}

function liveAssertion(home: string, space: string, instanceId?: string): Slot | undefined {
  const row = assertions.get(home)?.get(space);
  if (!row || row.expiresAt <= now() || (instanceId !== undefined && row.instanceId !== instanceId) || !supported.get(home)?.has(space)) return undefined;
  if (findMesh(space)?.catalogOwner !== row.owner || !signedInMachineAccounts(home).some(account => account.ownerKey === row.owner)) return undefined;
  return row;
}

export function machineAssertionFor(home: string, space: string, instanceId?: string): ServiceComputerProof | undefined {
  const row = liveAssertion(home, space, instanceId);
  return row && { token: row.token, sign: (url, nonce) => sign(row.key, "POST", url, nonce, row.token) };
}

export function machineAssertionIssueTime(home: string, space: string, owner: string): number | undefined {
  if (!liveAssertion(home, space)) return undefined;
  try {
    const row = liveAssertion(home, space, readDaemonServiceIdentity(space, home).instanceId);
    return row?.owner === owner ? row.issuedAt : undefined;
  } catch { return undefined; }
}

export function machineAssertionExpired(home: string, space: string): boolean {
  const row = assertions.get(home)?.get(space);
  return row !== undefined && row.expiresAt <= now();
}

export function machineAssertionLeaseExpiry(home: string, space: string, owner: string): number | undefined {
  const row = assertions.get(home)?.get(space);
  return row?.owner === owner ? row.expiresAt : undefined;
}

export function forgetMachineAssertion(home: string, space: string): void {
  assertions.get(home)?.delete(space);
  supported.get(home)?.delete(space);
  const revisions = removed.get(home) ?? new Map<string, number>();
  revisions.set(space, (revisions.get(space) ?? 0) + 1);
  removed.set(home, revisions);
}

export function machineAssertionHeartbeat(home: string, account: Account, machineId: string, slugs: readonly string[], enabled: boolean) {
  if (!enabled) return undefined;
  const identities = slugs.flatMap(space => {
    if (!supported.get(home)?.has(space) || findMesh(space)?.catalogOwner !== account.ownerKey) return [];
    try { return [readDaemonServiceIdentity(space, home)]; } catch { return []; }
  });
  const spaces = identities.map(({ space, instanceId }) => ({ space, instanceId }));
  const revisions = new Map(removed.get(home));
  const owner = account.ownerKey, current = assertions.get(home);
  return {
    requested: spaces.length > 0,
    refresh: spaces.some(({ space, instanceId }) => {
      const row = current?.get(space);
      return row?.owner !== owner || row.instanceId !== instanceId || row.refreshAt <= now();
    }),
    prepare() {
      if (spaces.length === 0) return undefined;
      const key = loadKey(home, account);
      return { key, request: { spaces, sign: (url: string, nonce?: string) => sign(key, "PUT", url, nonce) } };
    },
    accept(body: unknown, key: KeyObject | undefined) {
      const response = body as { computerAssertions?: unknown } | undefined;
      if (!key || !Array.isArray(response?.computerAssertions)) return false;
      const rows = new Map(assertions.get(home));
      const refreshed = new Set<string>();
      for (const raw of response.computerAssertions.slice(0, spaces.length)) {
        if (!raw || typeof raw.space !== "string" || typeof raw.token !== "string" || raw.token.length > 4096) continue;
        const identity = identities.find(row => row.space === raw.space);
        if (!identity) continue;
        try {
          if (revisions.get(identity.space) !== removed.get(home)?.get(identity.space)
            || readDaemonServiceIdentity(identity.space, home).instanceId !== identity.instanceId) continue;
          const p = decodeJwt(raw.token);
          if (p.computer_id !== machineId || p.space !== identity.space || p.sub !== account.sub || p.idp_iss !== account.issuer || p.account_public_key !== identity.accountPublicKey || p.instance_id !== identity.instanceId
            || typeof p.iat !== "number" || typeof p.exp !== "number" || !Number.isSafeInteger(p.iat) || !Number.isSafeInteger(p.exp) || p.exp <= now()
            || p.exp <= p.iat || p.exp - p.iat > 300) continue;
          const previous = rows.get(identity.space);
          if (previous?.owner === owner && previous.instanceId === identity.instanceId && previous.expiresAt > now()
            && (p.iat < previous.issuedAt || (p.iat === previous.issuedAt && p.exp <= previous.expiresAt))) continue;
          refreshed.add(identity.space);
          rows.set(identity.space, { owner, instanceId: identity.instanceId, token: raw.token,
            issuedAt: p.iat, expiresAt: p.exp, refreshAt: p.iat + Math.floor((p.exp - p.iat) / 2), key });
        } catch { /* The authority accepts only a verifiable assertion. */ }
      }
      assertions.set(home, rows);
      return refreshed.size === spaces.length;
    },
  };
}
