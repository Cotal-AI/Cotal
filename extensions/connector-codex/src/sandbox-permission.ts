/**
 * Codex runs an agent's commands in a sandbox that it makes from user namespaces. Ubuntu 24.04 keeps those from every program without an
 * AppArmor profile that allows them, and it has none for Codex. This names the command that gives this person's Codex such a profile.
 * Cotal shows the command and never runs it.
 */
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import type { LaunchObstacle } from "@cotal-ai/core";
import { npmCodex } from "./codex-program.js";

export const SANDBOX_PAGE = "https://docs.cotal.ai/docs/connect-codex/#linux-sandbox";
const PROFILES = "/etc/apparmor.d";

/** Whether AppArmor keeps user namespaces from programs without a profile for them. */
export function namespacesLimited(): boolean {
  try { return readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() === "1"; } catch { return false; }
}

/** The file that runs when `program` is started, which is how AppArmor knows it. For a script other than npm's `codex` nobody can tell. */
function programFile(program: string): string | undefined {
  try {
    const started = realpathSync(program), file = /\.js$/.test(started) ? realpathSync(npmCodex(started) ?? started) : started;
    const fd = openSync(file, "r"), head = Buffer.alloc(4);
    try { readSync(fd, head, 0, 4, 0); } finally { closeSync(fd); }
    return head.equals(Buffer.from("\x7fELF", "latin1")) ? file : undefined;
  } catch { return undefined; }
}

/** The command for the Codex at `program`, or the sentence that says why Cotal shows none. The profile belongs to this account's Codex alone:
 *  it names the one file, and only the version in the path of OpenAI's own installer is left open, so an update needs no new profile. */
export function sandboxPermission(program: string, uid = process.getuid!(), profiles = PROFILES): NonNullable<LaunchObstacle["command"]> | string {
  const file = programFile(program);
  if (!file) return "Cotal can't tell which file runs as Codex here, so it shows no command for that.";
  // Letters, digits and signs that neither the shell nor AppArmor reads as anything else.
  if (!/^[\w./+@-]+$/.test(file)) return `The path of Codex has a character that a terminal or AppArmor may read differently, so Cotal shows no command for it: ${file}.`;
  const name = `cotal-codex-${uid}`, profile = `${profiles}/${name}`, unknown = `Cotal can't read AppArmor's settings in ${profiles}, or it doesn't know this version of AppArmor, so it shows no command for it.`;
  if (!existsSync(`${profiles}/abi/4.0`)) return unknown;
  try {
    lstatSync(profile);
    return `${profile} is already there, and Cotal shows no command that would write over it.`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return unknown;
  }
  const named = file.replace(/^(.+\/packages\/standalone\/releases\/)[^/]+(\/bin\/codex)$/, "$1*$2");
  return {
    // `conv=excl` refuses to write over a file, also one that turns up after this look.
    run: `printf '%s\\n' 'abi <abi/4.0>,' 'profile ${name} "${named}" flags=(unconfined) {' '  userns,' '}' | sudo dd of=${profile} conv=excl status=none && sudo apparmor_parser -r ${profile}`,
    effect: "This lets Codex and the commands it starts create user namespaces, which Ubuntu blocks by default.",
    undo: `sudo apparmor_parser -R ${profile}; sudo rm ${profile}`,
  };
}
