/**
 * Who Cotal knows to use this computer account (SPEC 13.22). Anything that runs as the account can
 * read what the harness saves, so Cotal makes no claim within it. It refuses to make a server
 * runnable unless exactly one account is signed in to Cotal here, and it refuses when it cannot read
 * the sign-ins.
 *
 * The source is the sign-in registry (`idp-sessions.json`) of the state home the daemon uses: the
 * Manager names it in {@link SESSION_DIRECTORY_ENV}, and a launch without it reads the Cotal home.
 * The daemon loads its current sign-ins from that registry, before it writes an account's computer
 * record, so those records are not read: a second sign-in can exist before its record, and a record
 * kept after a sign-out names nobody. This reads what Cotal's own records show. It does not prove
 * that nobody else runs as the account.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HostAccount } from "@cotal-ai/core";

/** The daemon's private sign-in directory, which the Manager hands each seat it launches. */
export const SESSION_DIRECTORY_ENV = "COTAL_SESSION_DIRECTORY";

/** The Cotal home this process uses: `COTAL_HOME`, else the platform default. */
export function cotalHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.COTAL_HOME) return env.COTAL_HOME;
  if (process.platform === "win32") return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Cotal");
  return join(homedir(), ".cotal");
}

/** The directory whose sign-ins decide the account rule. */
export function signInDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return env[SESSION_DIRECTORY_ENV]?.trim() || cotalHomeDir(env);
}

/** The account key the daemon and the space registry use for an IdP origin and subject. */
export function accountKey(origin: string, sub: string): string {
  return createHash("sha256").update(`${origin}\0${sub}`).digest("hex");
}

/** The account that owns `space` on this computer: the `catalogOwner` of its registry record in the
 *  Cotal home, or undefined when the record is missing, unreadable or names none. */
export function spaceOwnerKey(space: string, home: string = cotalHomeDir()): string | undefined {
  try {
    const name = `space.${Buffer.from(space, "utf8").toString("hex")}.json`;
    const record = JSON.parse(readFileSync(join(home, "meshes", name), "utf8")) as { space?: unknown; catalogOwner?: unknown };
    return record.space === space && typeof record.catalogOwner === "string" && /^[0-9a-f]{64}$/.test(record.catalogOwner) ? record.catalogOwner : undefined;
  } catch {
    return undefined;
  }
}

/** The account keys signed in at `dir`, or undefined when the registry is missing, unreadable or
 *  malformed. Two sign-ins of one account at one IdP are one key. Nothing read is kept or logged. */
export function signedInAccounts(dir: string = signInDirectory()): Set<string> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(dir, "idp-sessions.json"), "utf8"));
  } catch {
    return undefined;
  }
  const file = parsed as { ver?: unknown; sessions?: unknown } | null;
  if (!file || typeof file !== "object" || file.ver !== 1 || !file.sessions || typeof file.sessions !== "object" || Array.isArray(file.sessions)) return undefined;
  const accounts = new Set<string>();
  for (const [idpUrl, session] of Object.entries(file.sessions as Record<string, unknown>)) {
    const sub = (session as { sub?: unknown } | null)?.sub;
    let origin: string;
    try { origin = new URL(idpUrl).origin; } catch { return undefined; }
    if (typeof sub !== "string" || !sub) return undefined;
    accounts.add(accountKey(origin, sub));
  }
  return accounts;
}

/** `single-owner` when exactly one account is signed in and it is the account that owns the agent's
 *  space; `shared` when more than one is signed in; `unknown` otherwise: no registry, no sign-in, or
 *  one sign-in for another account or for a space that names no owner. */
export function hostAccount(owner: string | undefined, dir: string = signInDirectory()): HostAccount {
  const accounts = signedInAccounts(dir);
  if (accounts === undefined || accounts.size === 0) return "unknown";
  if (accounts.size > 1) return "shared";
  return owner !== undefined && accounts.has(owner) ? "single-owner" : "unknown";
}

/** Whether the account rule lets a change make a server runnable. */
export function mayRun(account: HostAccount): boolean {
  return account === "single-owner" || account === "isolated";
}

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "::1"]);

/** Whether a broker connection protects what it carries: it requires TLS, or every server it may dial
 *  is a loopback address, so the traffic never leaves this computer. A `wss://` or `tls://` server is TLS.
 *  Plaintext to any other address is not protected. A server list that does not parse is not protected. */
export function protectedBroker(servers: string, tls: boolean): boolean {
  if (tls) return true;
  const list = servers.split(",").map((s) => s.trim()).filter(Boolean);
  if (list.length === 0) return false;
  return list.every((entry) => {
    let url: URL;
    try {
      url = new URL(entry.includes("://") ? entry : `nats://${entry}`);
    } catch {
      return false;
    }
    if (url.protocol === "wss:" || url.protocol === "tls:") return true;
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (LOOPBACK_NAMES.has(host)) return true;
    return isIP(host) === 4 && host.startsWith("127.");
  });
}
