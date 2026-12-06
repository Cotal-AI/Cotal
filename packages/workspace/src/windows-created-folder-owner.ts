import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { readWindowsBinding } from "./win32-process.js";

interface Dependencies {
  readonly read: (path: string) => { owner: string; self: string };
  readonly setOwner: (path: string, sid: string) => void;
}

const native: Dependencies = {
  read: path => readWindowsBinding((binding, target) => ({ owner: binding.securityInfo(target).owner, self: binding.userSid() }), path),
  setOwner: (path, sid) => {
    const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
    execFileSync(join(root, "System32", "icacls.exe"), [path, "/setowner", `*${sid}`], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  },
};

const refusal = "Cotal could not make its recovery folder private to this account, so nothing was replaced and the installed version is unchanged. Cause: ";

/** A folder this process has just created is owned by the account running it. An elevated token's default owner is the
 *  Administrators group, which the owner rule for the Cotal config tree refuses, so the creator gives its own folder to
 *  its account. It never runs on a folder made by anything else, never changes the access list and stops if the owner is
 *  not the account afterwards. The error leads with what happened and what is unchanged, then the raw cause. Windows only. */
export function ownCreatedFolder(path: string, dependencies: Partial<Dependencies> = {}): void {
  if (process.platform !== "win32" && dependencies.read === undefined) return;
  const { read, setOwner } = { ...native, ...dependencies };
  try {
    const before = read(path);
    if (before.owner === before.self) return;
    setOwner(path, before.self);
    if (read(path).owner !== before.self) throw new Error("the folder is not owned by this account after setting its owner");
  } catch (error) {
    throw new Error(`${refusal}${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
