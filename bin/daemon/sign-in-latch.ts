/** The sign-in-required latch for one account computer. It records the exact session handle the poll
 *  used when the provider rejected it, and it ends only when a different handle for the same provider
 *  and subject proves itself at the token route. Anything it can't establish keeps the latch: an
 *  unread or missing handle, the same handle, a handle for another subject, or a proof that fails. */
import { decodeJwt } from "jose";
import { fetchIdpJwt, loadIdpSession, normalizeIdpUrl, type IdpSession } from "@cotal-ai/auth";

const RETRY_PROOF_MS = 30_000;

export interface SignInLatch {
  readonly idpUrl: string;
  readonly sub: string;
  /** The rejected handle. Never cleared by itself. */
  readonly token: string;
  /** The last handle tried and when, so a failing replacement is asked at most every 30 seconds. */
  tried?: { readonly token: string; readonly at: number };
}

/** The handle a poll is about to use, read before the provider is asked. Undefined when it can't be read. */
export function sessionHandle(home: string, idpUrl: string): string | undefined {
  try { return loadIdpSession(home, idpUrl)?.token || undefined; } catch { return undefined; }
}

/** A latch bound to the rejected handle, or undefined when the handle or subject is unknown: the
 *  account then waits for the daemon's own sign-in, which starts it afresh. */
export function latchRejected(idpUrl: string | undefined, sub: string | undefined, token: string | undefined): SignInLatch | undefined {
  return idpUrl && sub && token ? { idpUrl: normalizeIdpUrl(idpUrl), sub, token } : undefined;
}

/** The cached session for this latch's provider when it is a new handle worth proving now. */
export function replacementFor(home: string, latch: SignInLatch | undefined, now = Date.now()): IdpSession | undefined {
  if (!latch) return undefined;
  let session: IdpSession | undefined;
  try { session = loadIdpSession(home, latch.idpUrl); } catch { return undefined; }
  if (!session?.token || session.token === latch.token || (session.sub !== undefined && session.sub !== latch.sub)) return undefined;
  if (latch.tried?.token === session.token && now - latch.tried.at < RETRY_PROOF_MS) return undefined;
  return session;
}

/** True only when the provider issues a token for this handle, for the latched subject. Any failure keeps the latch. */
export async function provesSameAccount(latch: SignInLatch, session: IdpSession, signal: AbortSignal): Promise<boolean> {
  latch.tried = { token: session.token, at: Date.now() };
  try { return decodeJwt(await fetchIdpJwt(latch.idpUrl, session.token, signal, true)).sub === latch.sub; }
  catch { return false; }
}
