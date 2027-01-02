import { resolveAuthProvider, type KeptSignIns } from "@cotal-ai/core";
import type { LaunchSignIns } from "@cotal-ai/workspace";

/** The account a hosted Manager was registered with, as opaque keys: `account` of its sign-in at each address of
 *  its server, absent where that sign-in named no account, and `accountServer` of a sign-in at that server that
 *  names no account, which is known in both cases. */
export interface RegisteredAccount { account?: string[]; accountServer?: string[] }

/**
 * Whether another person's account is signed in on this computer account (SPEC 13.22, Consent). Every
 * launch asks again. A Manager registered for one owner compares with the account it was registered
 * with, because a second person who signs in at the same server replaces that sign-in. Any other
 * Manager has no account of its own, so two different accounts are what tells it. A sign-in at another
 * server than the one the Manager was registered with is somebody else's, whether or not one of the two
 * names its account. The rest of the answer is for the agent's own later look. The Manager's account is known there also while it is signed out.
 */
export function otherPerson(remoteAuthority: RegisteredAccount | undefined): LaunchSignIns {
  let kept: KeptSignIns | undefined;
  try { kept = resolveAuthProvider().keptSignIns?.(); } catch { /* It cannot be told, as without a provider. */ }
  if (!kept) return { others: "unclear", files: [], known: [] };
  const own = remoteAuthority?.account, server = remoteAuthority?.accountServer, look = { files: kept.files, known: [...new Set([...own ?? [], ...kept.known])] };
  const elsewhere = server !== undefined && kept.servers.some((at) => !server.includes(at));
  if (elsewhere || (own === undefined ? kept.accounts.length > 1 : kept.accounts.some((account) => !own.includes(account)))) return { others: "signed-in", ...look };
  if (kept.unreadable.length) return { others: "unreadable", ...look };
  return { others: kept.complete && (remoteAuthority === undefined || own !== undefined) ? "none" : "unclear", ...look };
}
