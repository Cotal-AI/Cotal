/**
 * Whose sign-ins this computer account keeps (SPEC 13.22, Consent): those of the Cotal home in use, of
 * the user's own home and of the account's Manager services. Read only. An account leaves here as an
 * opaque key, never as a name, a subject or a token.
 */
import { join, resolve } from "node:path";
import { keptSignInKey, type KeptSignIns } from "@cotal-ai/core";
import { COTAL_CLOUD_IDPS, homeCotalDir, isCotalCloudIdp, serviceLoginStoresReport, userCotalDir, withServiceLoginStore } from "@cotal-ai/workspace";
import { listIdpAccounts, normalizeIdpUrl, SESSIONS_FILE } from "./login.js";
import { idpSessionDir } from "./session-context.js";

/** One sign-in under each address of its server, the first of which names the account. Cotal Cloud's two
 *  addresses are one sign-in server. Every other address is a server of its own. */
export const signInKeys = (idp: string, sub: string | undefined): string[] =>
  (isCotalCloudIdp(idp) ? COTAL_CLOUD_IDPS : [normalizeIdpUrl(idp)]).map((address) => keptSignInKey(address, sub));

export function readKeptSignIns(): KeptSignIns {
  const accounts = new Set<string>(), known = new Set<string>(), servers = new Set<string>(), named = new Set<string>(), unnamed = new Set<string>(), files = new Set<string>(), unreadable = new Set<string>();
  let unclear = false;
  const read = (dir: string, file = join(dir, SESSIONS_FILE)): void => {
    try {
      for (const { idp, sub } of listIdpAccounts(dir)) {
        const keys = signInKeys(idp, sub), server = signInKeys(idp, undefined)[0]!;
        servers.add(server);
        if (sub) { accounts.add(keys[0]!); named.add(server); }
        else { unclear = true; unnamed.add(server); }
        for (const key of keys) known.add(key);
      }
    } catch { unreadable.add(file); }
  };
  for (const dir of new Set([idpSessionDir(), homeCotalDir(), userCotalDir()].map((d) => resolve(d)))) {
    files.add(join(dir, SESSIONS_FILE));
    read(dir);
  }
  const services = serviceLoginStoresReport();
  if (services.skipped.length) unclear = true;
  for (const store of services.stores) {
    const file = join(resolve(store.directory), SESSIONS_FILE);
    files.add(file);
    try { withServiceLoginStore(store, (dir) => read(dir, file)); } catch { unreadable.add(file); }
  }
  // A sign-in that names no account is another one than any at another server.
  if (accounts.size + unnamed.size > 1) for (const server of unnamed) if (!named.has(server)) accounts.add(server);
  return { accounts: [...accounts], complete: !unclear && unreadable.size === 0, unclear, servers: [...servers], files: [...files], known: [...known], unreadable: [...unreadable] };
}

/** What a sign-in changes for MCP servers from Cloud (SPEC 13.22, Consent), or undefined where nothing. */
export function mcpAfterSignIn(replacedAnother: boolean): string | undefined {
  const kept = "Servers they already have stay until you remove them or restart the agent.";
  if (readKeptSignIns().accounts.length > 1)
    return `More than one account is signed in on this computer account, so agents here don't accept MCP servers from Cloud. ${kept}`;
  return replacedAnother
    ? `This sign-in replaced another account's. Agents that already run don't accept MCP servers from Cloud until you restart them. Where this computer was registered with the other account, agents don't accept them after a restart either. ${kept}` : undefined;
}
