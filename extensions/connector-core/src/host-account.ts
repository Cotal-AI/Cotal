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
