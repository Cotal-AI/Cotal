import { registry } from "@cotal-ai/core";
import { CommandFailure, COTAL_CLOUD_IDP, isCotalCloudIdp, loginRecoveryCommand, removeCatalogAccount, type ConversationSignOut, type KeptCatalogCredential, type UnconfirmedConversation } from "@cotal-ai/workspace";
import { clearSharedServiceSessions } from "./service-sessions.js";
import { conversationAccountKey, deleteIdpSession, deleteIdpSpaceCatalog, loadIdpSession, normalizeIdpUrl, revokeIdpSession, withIdpSessionLock, type IdpSession } from "./login.js";
import { withConversationLogoutSession, withIdpSessionDir } from "./session-context.js";

export type ConversationCleanupResult = {
  unconfirmedConversations?: readonly UnconfirmedConversation[];
  conversationCheck?: "unavailable";
  conversationCleanupRetried?: true;
};

export type SignOutIdpSessionResult =
  | { kind: "logout"; localLogin: "absent"; serverRevoked: null }
  | ({ kind: "logout"; serverRevoked: boolean; localLoginCleared: boolean; removedRegistrations: string[]; skippedServices: string[] } & ConversationCleanupResult);

export async function retireConversations(dir: string, idp: string, session: IdpSession, options?: { pendingOnly?: true; onProgress?: () => void; signal?: AbortSignal }): Promise<ConversationCleanupResult> {
  const hooks = registry.all<ConversationSignOut>("conversation-sign-out");
  const unconfirmedConversations: UnconfirmedConversation[] = [];
  let unavailable = hooks.length === 0;
  const normalized = normalizeIdpUrl(idp);
  const signal = options?.signal ?? AbortSignal.timeout(12_000);
  for (const hook of hooks) {
    try {
      const retire = () => hook.retire({ dir, idp: normalized, accountKey: conversationAccountKey(normalized, session.sub), ...options, signal });
      unconfirmedConversations.push(...await withIdpSessionDir(dir, () => withConversationLogoutSession(normalized, session, retire)));
    } catch { unavailable = true; }
  }
  return {
    ...(unavailable ? { conversationCheck: "unavailable" } : {}),
    ...(unconfirmedConversations.length ? { unconfirmedConversations } : {}),
  };
}

export async function retryConversationCleanup(dir: string, idp: string, session: IdpSession): Promise<void> {
  await retireConversations(dir, idp, session, { pendingOnly: true });
}

export function previousAccountConversationsNotice(dir: string, idp: string, sub: string): string | undefined {
  const normalized = normalizeIdpUrl(idp);
  const accountKey = conversationAccountKey(normalized, sub);
  if (!accountKey) return undefined;
  let count = 0;
  for (const hook of registry.all<ConversationSignOut>("conversation-sign-out")) {
    try { count += hook.count?.({ dir, idp: normalized, accountKey }) ?? 0; } catch {}
  }
  if (count < 1) return undefined;
  const login = loginRecoveryCommand(normalized);
  const logout = normalized === COTAL_CLOUD_IDP ? "cotal logout" : `cotal logout --idp ${normalized}`;
  const noun = count === 1 ? "approval" : "approvals";
  const pronoun = count === 1 ? "it" : "them";
  return `This computer still holds ${count} conversation ${noun} for the previous account or with no recorded account at its provider. Sign in to the previous account with \`${login}\` and run \`${logout}\`, or revoke ${pronoun} at the space authority, to end ${pronoun}.`;
}

export function conversationLogoutWarnings(result: ConversationCleanupResult): string[] {
  return [
    ...(result.conversationCheck === "unavailable" ? ["Saved conversations were not checked completely. Review their identities at the space authority."] : []),
    ...(result.unconfirmedConversations ?? []).map(({ label, space }) => {
      const name = label === undefined ? "A saved conversation" : `Conversation ${JSON.stringify(label)} in ${JSON.stringify(space)}`;
      return `${name}: retirement was not confirmed. Revoke the identity at its space authority.`;
    }),
  ];
}

/** How long the provider is asked to end a sign-in that ends on this computer in any case. */
const PROVIDER_LIMIT_MS = 5_000;

/** Gets the sign-in that a sign-out on this computer only has just removed here. It stays valid at the provider. */
export type ForgottenSignIn = { onForgotten?: (token: string) => void };

/** Runs a sign-out. When it ended a sign-in on this computer only, Cotal Cloud is asked to end the sessions that the desktop app's Cloud
 *  window opened with it, also where a later step of the sign-out failed. By then the sign-out has written its records and released its
 *  locks, so the window can't open another session with the sign-in and nothing waits for Cloud but the answer to this sign-out. */
export async function thenEndCloudWindow<T>(idp: string, signOut: (onForgotten: (token: string) => void) => Promise<T>): Promise<T> {
  let forgotten: string | undefined;
  try { return await signOut(token => { forgotten = token; }); }
  finally { if (forgotten !== undefined) await endCloudWindow(idp, forgotten); }
}

/** One request: the sign-out is finished whatever the answer is, and a session that Cloud didn't end runs out at its own time. */
async function endCloudWindow(idp: string, token: string): Promise<void> {
  const base = normalizeIdpUrl(idp);
  if (!isCotalCloudIdp(base)) return;
  try {
    const answer = await fetch(`${base}/handoff/sessions/end`, {
      method: "POST",
      redirect: "manual",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(PROVIDER_LIMIT_MS),
    });
    await answer.body?.cancel();
  } catch {}
}

/** Revoke or locally forget one provider session and remove its discovered spaces. With `finishHere` the saved conversations are
 *  asked until that signal and the provider for its own time after them, and the sign-in ends on this computer also where the
 *  provider doesn't confirm it. */
export async function signOutIdpSession({ dir, idp, local, finishHere, onCredentialKept, onConversationCleanup, onForgotten }: ForgottenSignIn & {
  dir: string;
  idp: string;
  local: boolean;
  finishHere?: AbortSignal;
  onCredentialKept?: (credential: KeptCatalogCredential) => void;
  onConversationCleanup?: () => void;
}): Promise<SignOutIdpSessionResult> {
  let session: ReturnType<typeof loadIdpSession>;
  try { session = loadIdpSession(dir, idp); }
  catch { throw new CommandFailure("refused", "SCHEMA_INVALID", "the cached login could not be read; nothing was cleared", { target: { idp } }); }
  if (!session) return { kind: "logout", localLogin: "absent", serverRevoked: null };
  let conversations: ConversationCleanupResult = { conversationCheck: "unavailable" };
  if (!local) {
    let reported = false;
    const onProgress = () => { if (!reported) { reported = true; onConversationCleanup?.(); } };
    // Each pass has its own time, so a space that doesn't answer in the first one is asked again in the second. With `finishHere` both share that
    // limit, and the second one has what is left.
    const pass = () => retireConversations(dir, idp, session!, { onProgress, signal: AbortSignal.any([AbortSignal.timeout(12_000), ...(finishHere ? [finishHere] : [])]) });
    conversations = await pass();
    if (conversations.unconfirmedConversations?.length || conversations.conversationCheck) {
      if (!finishHere?.aborted) conversations = await pass();
      const pending = conversations.unconfirmedConversations;
      if (pending?.length && pending.every(item => item.retryAtSignIn)) conversations.conversationCleanupRetried = true;
    }
  }
  let revoked = false;
  if (!local) {
    try { await revokeIdpSession(idp, session.token, finishHere && AbortSignal.timeout(PROVIDER_LIMIT_MS)); revoked = true; }
    catch { if (!finishHere) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", ["server-side session revocation was not confirmed; the local login is kept so it can be retried", ...conversationLogoutWarnings(conversations)].join("\n"), { target: { idp }, remedy: `retry logout for this provider, or revoke the session at the provider; to forget the login on this machine only, run \`cotal logout --idp ${idp} --local\`` }); }
  }
  const provider = local ? "the sign-in stays valid at the provider" : "the provider did not confirm the sign-out";
  // Only a sign-out that ends here in any case hands on which conversations it left open. The command line keeps its answer.
  const open = finishHere ? { native: { detail: conversations } } : {};
  const skippedServices: string[] = [];
  clearSharedServiceSessions(dir, idp, session, skippedServices);
  let localCleared = false;
  let removed: string[] = [];
  let credentialsKept: readonly KeptCatalogCredential[] = [];
  try {
    withIdpSessionLock(dir, () => {
      const current = loadIdpSession(dir, idp);
      if (current && current.token !== session!.token) return;
      deleteIdpSession(dir, idp);
      localCleared = true;
      if (local) onForgotten?.(session!.token);
      if (session!.sub) {
        const cleanup = removeCatalogAccount(deleteIdpSpaceCatalog(dir, idp, session!.sub));
        removed = cleanup.removed;
        credentialsKept = cleanup.credentialsKept;
        credentialsKept.forEach(credential => onCredentialKept?.(credential));
      }
    });
  } catch {
    if (!revoked && !localCleared) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `the cached login could not be confirmed cleared; ${provider}`, { target: { idp } });
    if (!revoked) throw new CommandFailure("partial", "OPERATION_PARTIAL", `the cached login was cleared, but discovered-space cleanup was not confirmed; ${provider}`, { target: { idp }, ...open, changed: [{ kind: "local-login", idp, cleared: true }] });
    throw new CommandFailure("partial", "OPERATION_PARTIAL", localCleared ? "the server session was revoked and the cached login cleared, but discovered-space cleanup was not confirmed" : "the server session was revoked, but local cleanup was not confirmed", { target: { idp }, ...open, changed: [{ kind: "idp-session", idp, revoked: true }, ...(localCleared ? [{ kind: "local-login", idp, cleared: true }] : [])] });
  }
  // Where the provider didn't end the sign-in, a copy or credential left here still counts.
  if (finishHere && !revoked && localCleared && (skippedServices.length || credentialsKept.length))
    throw new CommandFailure("partial", "OPERATION_PARTIAL", `the cached login was cleared, but some of its copies or credentials on this computer were not; ${provider}`, { target: { idp }, ...open, changed: [{ kind: "local-login", idp, cleared: true }] });
  return { kind: "logout", serverRevoked: revoked, localLoginCleared: localCleared, removedRegistrations: removed, skippedServices, ...conversations };
}
