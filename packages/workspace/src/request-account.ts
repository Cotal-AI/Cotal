/**
 * A space's request account (SPEC 13.2) on the signer holder's side: its record in the secret store, and
 * how a start gets it ready.
 *
 * The record holds the account's keys, so it sits with the space's other signing material and never among
 * what a delivery daemon reads. The daemon gets one credential from it: the request reader.
 */
import {
  accountRevocations, addRequestAccountEndpoint, ARTIFACTS_ENDPOINT, createRequestAccount, importRequestAccount, isAccountNkey, mintRequestReaderCreds, newIdentity,
  type RequestAccountAuth, type RequestReader, type SecretStore, type SpaceAuth,
} from "@cotal-ai/core";
import { BROKER_AUTH_KEY, putSpaceAuth, replaceSpaceAccountAuth, spaceSegment } from "./auth-paths.js";

/** Where a space's request account lives in the root's secret store. */
export const requestAccountKey = (space: string): string => `auth/${spaceSegment(space)}/request-account.json`;

/** The endpoints whose requests come through the account: every one a delivery daemon serves. */
const REQUEST_ENDPOINTS: readonly string[] = [ARTIFACTS_ENDPOINT];

/** The space's request account, or `undefined` when it has none. A record that does not parse is refused. */
export async function readRequestAccount(store: SecretStore, space: string): Promise<RequestAccountAuth | undefined> {
  const key = requestAccountKey(space), raw = await store.get(key);
  if (raw === undefined) return undefined;
  let r: { v?: unknown } & Partial<RequestAccountAuth> | null;
  try { r = JSON.parse(raw) as typeof r; } catch { r = null; }
  const a = r?.account;
  if (r?.v !== 1 || r.space !== space || !Array.isArray(r.endpoints) || !isAccountNkey(a?.pub ?? "") || !isAccountNkey(a?.signingPub ?? "") || !a?.jwt || !a.seed || !a.signingSeed)
    throw new Error(`${key}: the request account record is not well formed; restore it from a backup, or remove it and start the mesh again`);
  if (r.classCommands !== undefined && (!Array.isArray(r.classCommands) || r.classCommands.some(command =>
    typeof command?.endpoint !== "string" || typeof command.command !== "string")))
    throw new Error(`${key}: the request account's class commands are not well formed`);
  return { space, endpoints: r.endpoints, account: a, ...(r.classCommands ? { classCommands: r.classCommands } : {}) };
}

export async function saveRequestAccount(store: SecretStore, requests: RequestAccountAuth): Promise<void> {
  await store.put(requestAccountKey(requests.space), JSON.stringify({ v: 1, ...requests }));
}

/** The space's request account, made and saved on first use, and the data account's claim with the imports from
 *  it, which the caller saves. Call it under the space's claim lock. */
export async function requestAccountFor(store: SecretStore, auth: SpaceAuth, endpoint?: string): Promise<{ requests: RequestAccountAuth; jwt: string }> {
  let requests = await readRequestAccount(store, auth.space);
  if (requests === undefined) {
    requests = await createRequestAccount(auth, auth.space, [...new Set([...REQUEST_ENDPOINTS, ...(endpoint ? [endpoint] : [])])]);
    await saveRequestAccount(store, requests);
  } else if (endpoint && !requests.endpoints.includes(endpoint)) {
    requests = await addRequestAccountEndpoint(auth, requests, endpoint);
    await saveRequestAccount(store, requests);
  }
  return { requests, jwt: await importRequestAccount(auth, auth.account.jwt, requests) };
}

/** Get a space whose broker is about to start ready to serve such an endpoint: both accounts are saved, and the
 *  returned trust is the one to render. Call it under the space's claim lock. */
export async function prepareRequestAccount(store: SecretStore, auth: SpaceAuth): Promise<SpaceAuth> {
  const { jwt } = await requestAccountFor(store, auth);
  if (jwt === auth.account.jwt) return auth;
  const next: SpaceAuth = { ...auth, account: { ...auth.account, jwt } };
  // A root from before the trust record was split has no account record of its own to replace.
  if ((await store.get(BROKER_AUTH_KEY)) === undefined) await putSpaceAuth(store, next);
  else await replaceSpaceAccountAuth(store, { space: next.space, account: next.account });
  return next;
}

/** Mint the credential a delivery daemon reads an endpoint's requests with. Waits until its issue second is
 *  later than the one the account last retired its readers at. */
export async function mintRequestReader(requests: RequestAccountAuth, reader: RequestReader): Promise<string> {
  const retired = accountRevocations(requests.account.jwt)["*"] ?? 0;
  while (Math.floor(Date.now() / 1000) <= retired) await new Promise((r) => setTimeout(r, 100));
  return mintRequestReaderCreds(requests, reader, newIdentity());
}
