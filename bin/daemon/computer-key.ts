/**
 * This computer's own key for one signed-in account.
 *
 * The account's host takes the public half with a heartbeat. From then on a signed proof tells it that a
 * request comes from this computer, and not only from somebody with the same sign-in.
 *
 * - There is one key for each account. It's made once, in the folder that keeps the account's records for this computer.
 * - A damaged key is never replaced, because the host knows this computer by it.
 * - The private half stays in its file. No error, log line or status carries it.
 * - It goes when the account says that it removed this computer. A sign-out keeps it: the host still knows this computer
 *   by it at the next sign-in, and without a sign-in it opens nothing.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { SignJWT } from "jose";
import type { requestAccountMachine } from "@cotal-ai/auth";
import { claimIdentityRecord } from "@cotal-ai/workspace";
import { accountRecordDir } from "./account-identity.js";

export const COMPUTER_KEY_RECORD = "computer-key.json";

type Account = { issuer: string; sub: string };
type PrivateJwk = { kty: "OKP"; crv: "Ed25519"; x: string; d: string };
interface ComputerKey { v: 1; kind: "cotal-computer-key"; jwk: PrivateJwk }

/** Signs one request. Each call makes a new proof, because a host refuses one that it has seen. */
export type RequestProof = Exclude<Parameters<typeof requestAccountMachine>[0]["proof"], "ask" | undefined>;

function computerKey(raw: unknown): ComputerKey | undefined {
  const value = raw as Partial<ComputerKey> | null, jwk = value?.jwk;
  if (value?.v !== 1 || value.kind !== "cotal-computer-key" || jwk?.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string" || typeof jwk.d !== "string") return undefined;
  try { return createPublicKey(createPrivateKey({ key: jwk, format: "jwk" })).export({ format: "jwk" }).x === jwk.x ? value as ComputerKey : undefined; }
  catch { return undefined; }
}

/** The proof of this computer for an account (RFC 9449), with its key read from the account's records or made there. */
export function computerProof(home: string, account: Account): RequestProof {
  const { jwk } = claimIdentityRecord(join(accountRecordDir(home, account), COMPUTER_KEY_RECORD), "this computer's key for an account", computerKey,
    (): ComputerKey => ({ v: 1, kind: "cotal-computer-key", jwk: generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }) as PrivateJwk }));
  const key = createPrivateKey({ key: jwk, format: "jwk" }), shown = { kty: jwk.kty, crv: jwk.crv, x: jwk.x };
  return (method, url) => new SignJWT({ htm: method, htu: url }).setProtectedHeader({ alg: "EdDSA", typ: "dpop+jwt", jwk: shown }).setIssuedAt().setJti(randomUUID()).sign(key);
}

/** The account removed this computer, so its key names nothing any more. */
export function forgetComputerKey(home: string, account: Account): void {
  rmSync(join(accountRecordDir(home, account), COMPUTER_KEY_RECORD), { force: true });
}
