import { resolve } from "node:path";
import type { ParsedArgs } from "@cotal-ai/core";
import { authDir, canonicalRoot, findCotalRoot, readMaintenanceJournal, resolveMeshTarget, userAuthSpacesOnDisk } from "@cotal-ai/workspace";
import { ENROLLMENT_FILE_ENV, ENROLLMENT_URL_ENV } from "../commands/spawn-enrollment.js";
import { holdsManagedHandoff } from "../managed-handoff.js";

/** Only a launch through the installed local stack can use its already-reconciled connectors. */
export function isLocalManagedLaunch(values: ParsedArgs["values"]): boolean {
  if (values.detach !== true || values.foreground === true || values.on !== undefined || values.creds !== undefined ||
      values.server !== undefined || values["enrollment-file"] !== undefined || holdsManagedHandoff() ||
      process.env[ENROLLMENT_URL_ENV] || process.env[ENROLLMENT_FILE_ENV] ||
      process.env.COTAL_NAME || process.env.COTAL_ID || process.env.COTAL_LIFECYCLE_UID || process.env.COTAL_ACCEPTED_TOKEN) return false;
  try {
    const space = typeof values.space === "string" ? values.space : undefined;
    const target = resolveMeshTarget(process.cwd(), { space, readOnly: true });
    return target.origin === "up" && target.mode !== "user";
  } catch { return false; }
}

/** For `up` and `up --restore`, which start a stack on this machine: whether its start counts as a
 *  local launch. The root is fixed against the invoking folder, before `up` changes into its `--root`:
 *  a `--root` is that folder itself, as `up` takes it, and otherwise the root is found from the
 *  invoking folder when the check runs, once a fresh folder has its own `.cotal`. `up` runs a stack
 *  for a `--root` from inside the root it selected, so the check counts a `--root` only while the
 *  working folder is that same root: a link retargeted between the two selections keeps the strict
 *  gate. A seed that runs once `up` has returned to the invoking folder is given (`after`) the root `up`
 *  selected and verified, and counts a `--root` only when that root is the fixed one; with none given,
 *  it keeps the strict gate. A manifest start decides its auth
 *  mode from the file, so it never counts. A user-auth stack, whether requested, kept by a restore's
 *  preserved cut or already recorded in the root, does not count either. */
export function localUpLaunch(values: ParsedArgs["values"]): ((after?: { selected?: string }) => boolean) | undefined {
  if (values.file !== undefined || values["user-auth"] === true) return undefined;
  const named = typeof values.root === "string" ? canonicalRoot(resolve(values.root)) : undefined, invoked = process.cwd();
  return (after) => {
    try {
      const at = after ? after.selected : process.cwd();
      if (named !== undefined && (at === undefined || canonicalRoot(at) !== named)) return false;
      const root = named ?? findCotalRoot(invoked);
      return readMaintenanceJournal(root)?.mode !== "user" && userAuthSpacesOnDisk(authDir(root)).length === 0;
    } catch { return false; }
  };
}
