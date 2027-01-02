/**
 * Whether MCP servers from Cloud run on this computer (SPEC 13.22, Consent). For an agent that a Manager
 * registered for one owner launches for that owner they are on from the start. For every other agent they
 * are off until the computer's user runs `cotal host mcp allow`. `cotal host mcp deny` switches them off
 * for all, and `cotal host mcp reset` takes a saved choice back. Where another person's account is signed in on the same computer account, or a
 * sign-in file is there and cannot be read, they are off, whatever the setting says. The Manager decides at each launch and pins the answer into the seat's env as
 * {@link MCP_CONSENT_ENV}, a `COTAL_` key a persona's `spawn.env` cannot set. A change applies to seats
 * launched after it, except that a running seat looks again before it adds or enables a server: a `deny`
 * counts there at once, and so does an account that was not signed in at its launch.
 *
 * A server runs as this computer account, with what the account can reach, like the agent's own tools.
 * Cotal gives no isolation within the account.
 */
import { readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { mkSecretDir, writeSecretFileAtomic, type UserAuthLaunch } from "@cotal-ai/core";
import { homeCotalDir, userCotalDir } from "./cotal-home.js";

/** The seat env key that carries the answer the Manager gave at launch. */
export const MCP_CONSENT_ENV = "COTAL_MCP_FROM_CLOUD";
/** The seat env key with what the seat's own later look reads, as JSON: the files of the setting
 *  (`settings`), the sign-in files (`signIns`) and the keys of the sign-ins at the launch (`known`). */
export const MCP_LOOK_AGAIN_ENV = "COTAL_MCP_LOOK_AGAIN";
const FILE = "mcp-from-cloud.json";

/** The computer user's choice. `none` where they never made one, `unreadable` where it cannot be read. */
export type McpSetting = "allow" | "deny" | "none" | "unreadable";
/** Whether another person's account is signed in on this computer account. `unreadable` where a sign-in file is
 *  there and cannot be read, `unclear` where it cannot be told for another reason. */
export type OtherPerson = "none" | "signed-in" | "unreadable" | "unclear";
/** What a Manager read about the kept sign-ins for one launch: that answer, and what a later look compares. */
export interface LaunchSignIns { others: OtherPerson; files: string[]; known: string[] }

/** The setting's file under the daemon's state in `home`. */
export function mcpConsentPath(home: string = homeCotalDir()): string {
  return join(home, "daemon", FILE);
}

function saved(home: string): McpSetting {
  let text: string;
  try { text = readFileSync(mcpConsentPath(home), "utf8"); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "unreadable"; }
  try {
    const parsed = JSON.parse(text) as { v?: unknown; allow?: unknown } | null;
    return parsed?.v === 1 && typeof parsed.allow === "boolean" ? parsed.allow ? "allow" : "deny" : "unreadable";
  } catch { return "unreadable"; }
}

/** The setting for Managers under `home`. A Manager service can have a home of its own, which the user's
 *  command does not write to, so a `deny` in the user's own home counts there too. An `allow` does not. */
export function mcpSetting(home: string = homeCotalDir(), userHome: string = userCotalDir()): McpSetting {
  const own = saved(home);
  if (own === "deny" || own === "unreadable" || resolve(home) === resolve(userHome)) return own;
  const user = saved(userHome);
  return user === "deny" || user === "unreadable" ? user : own;
}

/** Each saved choice that keeps them off: that of `home` first, then that of the user's own home. */
export function mcpBlockedBy(home: string = homeCotalDir(), userHome: string = userCotalDir()): { path: string; unreadable: boolean }[] {
  return [...new Set([home, userHome].map((at) => resolve(at)))].flatMap((at) => {
    const setting = saved(at);
    return setting === "deny" || setting === "unreadable" ? [{ path: mcpConsentPath(at), unreadable: setting === "unreadable" }] : [];
  });
}

/** Save the choice. The file is owner-only, in the daemon's private state. */
export function setMcpConsent(allow: boolean, home: string = homeCotalDir()): void {
  mkSecretDir(join(home, "daemon"));
  writeSecretFileAtomic(mcpConsentPath(home), `${JSON.stringify({ v: 1, allow })}\n`);
}

/** Take the saved choice back, so that only the user's own agents have them on, as on a new computer. */
export function resetMcpConsent(home: string = homeCotalDir()): void {
  rmSync(mcpConsentPath(home), { force: true });
}

/** The answer for one launch. `ownAgent`: a Manager registered for one owner launches it for that owner. */
export function mcpAllowed(setting: McpSetting, ownAgent: boolean, others: OtherPerson): boolean {
  if (setting === "allow") return others === "none" || others === "unclear";
  return setting === "none" && ownAgent && others === "none";
}

/** The seat env for one answer. */
export function consentPin(allowed: boolean): Record<string, string> {
  return { [MCP_CONSENT_ENV]: allowed ? "1" : "0" };
}

/** One decision for one launch, at final materialization. The launch options, which decide the launch
 *  copy of saved servers, and the seat env pin get the same value, so the two can never disagree. */
export function decideLaunchConsent<T extends { mcpFromCloud?: boolean; userAuth?: UserAuthLaunch }>(
  opts: T, { others, files, known }: LaunchSignIns, home: string = homeCotalDir(), userHome: string = userCotalDir(),
): { opts: T; env: Record<string, string> } {
  const allowed = mcpAllowed(mcpSetting(home, userHome), opts.userAuth?.managerOwnerMatch === true, others);
  const settings = [...new Set([home, userHome].map((at) => resolve(mcpConsentPath(at))))];
  return { opts: { ...opts, mcpFromCloud: allowed }, env: { ...consentPin(allowed), [MCP_LOOK_AGAIN_ENV]: JSON.stringify({ settings, signIns: files, known }) } };
}

/** A launch with no Manager: the seat env with the answer set off, so a value inherited from the
 *  launching shell never reaches the seat. */
export function withoutMcpConsent(env: Record<string, string> | undefined): Record<string, string> {
  return { ...env, [MCP_CONSENT_ENV]: "0" };
}
