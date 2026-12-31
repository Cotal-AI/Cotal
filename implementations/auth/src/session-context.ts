import { AsyncLocalStorage } from "node:async_hooks";
import { homeCotalDir } from "@cotal-ai/workspace";
import type { IdpSession } from "./login.js";

const sessions = new AsyncLocalStorage<string>();
const exchangeRetries = new AsyncLocalStorage<true>();
const conversationLogoutSession = new AsyncLocalStorage<{ idp: string; session: IdpSession }>();

/** Keep cleanup on the session being revoked even if another login is committed during sign-out. */
export function withConversationLogoutSession<T>(idp: string, session: IdpSession, run: () => T): T {
  return conversationLogoutSession.run({ idp, session }, run);
}

export function conversationLogoutLogin(idp: string): IdpSession | undefined {
  const pinned = conversationLogoutSession.getStore();
  return pinned?.idp === idp ? pinned.session : undefined;
}

/** Select the machine session for this asynchronous operation without changing mesh lookup. */
export function withIdpSessionDir<T>(dir: string, run: () => T): T {
  return sessions.run(dir, run);
}

/** The selected machine session, or the ordinary login store for an operator command. */
export function idpSessionDir(): string {
  return sessions.getStore() ?? homeCotalDir();
}

/** Allow each remote credential exchange in one continuity read to retry for two minutes of its own.
 *  The scope holds no clock, so time spent elsewhere in it, such as at a prompt, counts against nothing. */
export function withRemoteExchangeRetry<T>(run: () => T): T {
  return exchangeRetries.run(true, run);
}

/** False outside an explicitly retrying continuity read. */
export function remoteExchangeRetryAllowed(): boolean {
  return exchangeRetries.getStore() === true;
}
