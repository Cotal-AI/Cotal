/**
 * The link that gives an agent's own Codex folder the person's sign-in. macOS and Linux let every
 * account make it. Windows lets one only with Developer Mode on, or where the process holds the right
 * to make symbolic links, which an administrator's does.
 */
import { spawnSync } from "node:child_process";
import { statSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, win32 } from "node:path";

const NEEDS_DEVELOPER_MODE =
  "Codex agents can't run on this computer yet. Windows doesn't let this account make the link they need for the sign-in. " +
  "It allows that when Developer Mode is on, a setting for the whole computer that an administrator can change in Windows Settings.";
const CURRENT_VERSION = "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion";

/** The person's Codex folder. A launch passes its `CODEX_HOME` on, so the launcher and the agent's host name the same one. */
export function operatorCodexHome(): string {
  return resolve(process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"));
}

const signInOf = (codexHome: string): string => join(codexHome, "auth.json");

/** Whether the file is there, without opening it. Throws when that can't be told. */
function isThere(file: string): boolean {
  try {
    statSync(file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

/** What one of Windows' own programs prints, or undefined when it gave no answer. */
function ask(program: string, args: string[]): string | undefined {
  const root = process.env.SystemRoot || process.env.windir;
  if (!root || !win32.isAbsolute(root)) return undefined;
  const ran = spawnSync(win32.join(root, "System32", program), args, { encoding: "utf8", windowsHide: true, timeout: 5_000 });
  return ran.status === 0 ? ran.stdout : undefined;
}

/** Whether Developer Mode is on, or undefined when Windows gave no clear answer. */
function developerMode(): boolean | undefined {
  const values = ask("reg.exe", ["query", `${CURRENT_VERSION}\\AppModelUnlock`]);
  if (values === undefined) {
    // A computer on which nobody ever opened the setting has no such key.
    const keys = ask("reg.exe", ["query", CURRENT_VERSION]);
    return keys === undefined || /\\AppModelUnlock\s*$/im.test(keys) ? undefined : false;
  }
  if (!/^\s+AllowDevelopmentWithoutDevLicense\s/im.test(values)) return false;
  const value = /^\s+AllowDevelopmentWithoutDevLicense\s+REG_DWORD\s+0x([0-9a-f]+)\s*$/im.exec(values);
  return value ? Number.parseInt(value[1]!, 16) !== 0 : undefined;
}

/** Whether this process holds the right to make symbolic links, or undefined when Windows gave no clear answer. */
function holdsLinkRight(): boolean | undefined {
  const rights = ask("whoami.exe", ["/priv", "/fo", "csv", "/nh"]);
  // Every ordinary process holds this one, so a list without it is not a whole list.
  if (!rights?.includes("SeChangeNotifyPrivilege")) return undefined;
  return rights.includes("SeCreateSymbolicLinkPrivilege");
}

/** True only when Windows itself said that this account can't make a link. */
const linksRefused = (): boolean => process.platform === "win32" && developerMode() === false && holdsLinkRight() === false;

/** Why no agent of this account can start, or undefined. It reads and changes nothing. An unclear
 *  answer is no refusal and no permission either: {@link linkSignIn} then finds out. */
export function signInLinkRefusal(): string | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    if (!isThere(signInOf(operatorCodexHome()))) return undefined;
  } catch {
    return undefined;
  }
  return linksRefused() ? NEEDS_DEVELOPER_MODE : undefined;
}

/** Link the sign-in in `operatorHome` into `agentHome`. Without a sign-in there is nothing to link, and Codex says so itself. */
export function linkSignIn(operatorHome: string, agentHome: string): void {
  const signIn = signInOf(operatorHome);
  let there: boolean;
  try {
    there = isThere(signIn);
  } catch (e) {
    throw new Error(`Cotal can't tell whether you are signed in to Codex: ${(e as Error).message}`, { cause: e });
  }
  if (!there) return;
  try {
    symlinkSync(signIn, signInOf(agentHome));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EPERM" && linksRefused()) throw new Error(NEEDS_DEVELOPER_MODE, { cause: e });
    throw new Error(`Cotal couldn't link your Codex sign-in into this agent's own Codex folder: ${(e as Error).message}`, { cause: e });
  }
}
