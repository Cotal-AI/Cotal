/**
 * The link that gives an agent's own Codex folder the person's sign-in. macOS and Linux let every
 * account make it. Windows lets one only with Developer Mode on, or where the process holds the right
 * to make symbolic links, which an administrator's does.
 */
import { spawnSync } from "node:child_process";
import { statSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve, sep, win32 } from "node:path";
import type { LaunchObstacle } from "@cotal-ai/core";

const NEEDS_DEVELOPER_MODE =
  "Codex agents can't run on this computer yet. Windows doesn't let this account make the link they need for the sign-in. " +
  "It allows that when Developer Mode is on, a setting for the whole computer that an administrator can change in Windows Settings.";
const OWN_SIGN_IN = "An agent can also have a Codex sign-in of its own instead: https://docs.cotal.ai/docs/connect-codex/#own-sign-in";
const UNCLEAR = "Cotal couldn't check whether Windows lets Codex agents use your sign-in. The next agent you start shows it.";
const CURRENT_VERSION = "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion", UNLOCK = `${CURRENT_VERSION}\\AppModelUnlock`;

/** The person's Codex folder, as this process finds it. */
export function operatorCodexHome(): string {
  return resolve(process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"));
}

/** Whether the agent's host links the same sign-in that is found here. The launch passes `CODEX_HOME` on as it is written. The host
 *  runs in the agent's folder, so it may find another place by a relative path, or by one that names no drive. And an agent whose
 *  own Codex folder is the one named gets no link. */
function linksTheSame(): boolean {
  const named = process.env.CODEX_HOME?.trim();
  if (!named) return true;
  return isAbsolute(named) && (sep === "/" || parse(named).root.length > 1) && !/[\\/]\.cotal[\\/]codex[\\/][^\\/]+$/i.test(resolve(named));
}

const signInOf = (codexHome: string): string => join(codexHome, "auth.json");

/** Whether the file is there, without opening it. Throws when that can't be told. */
function isThere(file: string): boolean {
  try {
    statSync(file);
    return true;
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw e;
  }
}

/** The lines that one of Windows' own programs prints, without the empty ones, or undefined when it gave no answer. */
function ask(program: string, args: string[]): string[] | undefined {
  const root = process.env.SystemRoot || process.env.windir;
  if (!root || !win32.isAbsolute(root)) return undefined;
  const ran = spawnSync(win32.join(root, "System32", program), args, { encoding: "utf8", windowsHide: true, timeout: 5_000 });
  return ran.status === 0 ? ran.stdout.split(/\r?\n/).filter(line => line.trim()) : undefined;
}

/** Whether `reg.exe` names this key. A key stands at the start of its line, and the values of the one asked about are indented below it. */
const names = (lines: readonly string[], key: string): boolean => lines.some(line => line.toLowerCase() === key.toLowerCase());

/** Whether Developer Mode is on, or undefined when Windows gave no clear answer. */
function developerMode(): boolean | undefined {
  const values = ask("reg.exe", ["query", UNLOCK]);
  if (values && names(values, UNLOCK)) {
    const row = values.find(line => /^\s+AllowDevelopmentWithoutDevLicense(\s|$)/i.test(line));
    if (!row) return false;
    const value = /\sREG_DWORD\s+0x([0-9a-f]+)$/i.exec(row);
    return value ? Number.parseInt(value[1]!, 16) !== 0 : undefined;
  }
  if (values?.length) return undefined;
  // It prints nothing for a key without values, and fails for one that isn't there. The key above lists it in the first case only.
  const keys = ask("reg.exe", ["query", CURRENT_VERSION]);
  return keys && names(keys, CURRENT_VERSION) && names(keys, UNLOCK) === (values !== undefined) ? false : undefined;
}

/** Whether this process holds the right to make symbolic links, or undefined when Windows gave no clear answer. */
function holdsLinkRight(): boolean | undefined {
  const rights = ask("whoami.exe", ["/priv", "/fo", "csv", "/nh"])?.map(line => /^"(Se\w+)","[^"]*","[^"]*"$/.exec(line)?.[1]);
  // Every ordinary process holds this one, so a list without it is not a whole list, and neither is one with another kind of line.
  if (!rights?.includes("SeChangeNotifyPrivilege") || rights.includes(undefined)) return undefined;
  return rights.includes("SeCreateSymbolicLinkPrivilege");
}

/** Whether this account may make a link: no only when Windows itself said so about both, and undefined when it isn't clear. */
export function mayLink(): boolean | undefined {
  if (process.platform !== "win32") return true;
  const mode = developerMode();
  if (mode) return true;
  const right = holdsLinkRight();
  return right || (mode === false ? right : undefined);
}

/** What keeps the agents that this account starts here from the sign-in found here, or undefined when nothing is known to. It reads
 *  and changes nothing, and is no permission: {@link linkSignIn} still finds out. */
export function signInLinkObstacle(): LaunchObstacle | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    if (!isThere(signInOf(operatorCodexHome()))) return undefined;
  } catch {
    return { reason: UNCLEAR };
  }
  const may = mayLink();
  if (may) return undefined;
  return may === false && linksTheSame() ? { reason: NEEDS_DEVELOPER_MODE, setting: "windows-developer-mode" } : { reason: UNCLEAR };
}

/** Why an agent that this process starts can't get its link, or undefined when that isn't certain. */
export function signInLinkRefusal(): string | undefined {
  const found = linksTheSame() ? signInLinkObstacle() : undefined;
  return found?.setting && `${found.reason} ${OWN_SIGN_IN}`;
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
    if ((e as NodeJS.ErrnoException).code === "EPERM" && mayLink() === false) throw new Error(NEEDS_DEVELOPER_MODE, { cause: e });
    throw new Error(`Cotal couldn't link your Codex sign-in into this agent's own Codex folder: ${(e as Error).message}`, { cause: e });
  }
}
