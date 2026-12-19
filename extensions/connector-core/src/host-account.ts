/**
 * Who else Cotal knows to use this computer account (SPEC 13.22). Anything that runs as the account
 * can read what the harness saves, so Cotal makes no claim within it. It refuses to make a server
 * runnable when its own records show more than one Cotal owner here, and when it cannot read them.
 *
 * The records are the signed-in accounts of this account's Cotal home (`daemon/accounts`, one folder
 * per account). This answers what Cotal's own records show. It does not prove that nobody else runs
 * as the account.
 */
import { readdirSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HostAccount } from "@cotal-ai/core";

const ACCOUNT_DIR = /^[0-9a-f]{64}$/;

/** The Cotal home this process uses: `COTAL_HOME`, else the platform default. */
export function cotalHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.COTAL_HOME) return env.COTAL_HOME;
  if (process.platform === "win32") return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Cotal");
  return join(homedir(), ".cotal");
}

/** `single-owner` when the home records at most one signed-in account, `shared` when it records more,
 *  and `unknown` when the records cannot be read. A home with no account folder yet is one owner. */
export function hostAccount(home: string = cotalHomeDir()): HostAccount {
  let entries: string[];
  try {
    entries = readdirSync(join(home, "daemon", "accounts"));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "single-owner" : "unknown";
  }
  const accounts = entries.filter((e) => ACCOUNT_DIR.test(e));
  if (accounts.length !== entries.filter((e) => !e.startsWith(".")).length) return "unknown";
  return accounts.length > 1 ? "shared" : "single-owner";
}

/** Whether the account rule lets a change make a server runnable. */
export function mayRun(account: HostAccount): boolean {
  return account === "single-owner" || account === "isolated";
}

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "::1"]);

/** Whether a broker connection protects what it carries: it requires TLS, or every server it may dial
 *  is a loopback address, so the traffic never leaves this computer. A `wss://` or `tls://` server is TLS. Plaintext to any other address
 *  is not protected. A server list that does not parse is not protected. */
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
