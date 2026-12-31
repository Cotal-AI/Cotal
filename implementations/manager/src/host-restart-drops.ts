import { createHash } from "node:crypto";
import { join } from "node:path";
import { assertLifecycleToken, assertValidName, ensureDirNoSymlink, realDirNoSymlink, rejectionText, unlinkFileNoFollow, writeSecretFileAtomic } from "@cotal-ai/core";
import { spaceSegment } from "@cotal-ai/workspace";
import { z } from "zod";
import { readOwnedPrivateFile } from "./owned-private-file.js";

const reason = z.enum(["permission-map-missing", "launch-unavailable", "authority-ended"]);
export type HostRestartDropReason = z.infer<typeof reason>;
const diagnosis = z.strictObject({ owner: z.string().min(1), lifecycleUid: z.string().min(1), reason });
export type HostRestartDrop = z.infer<typeof diagnosis> & { name: string };
export const HOST_RESTART_DROP_DETAIL = "ai.cotal.host-restart-drop";

export function hostRestartDropText({ name, reason }: HostRestartDrop): string {
  const why = {
    "permission-map-missing": "its OpenCode permission map was not saved",
    "launch-unavailable": "its recorded launch could not be used again",
    "authority-ended": "its grant for this lifecycle had ended",
  }[reason];
  return `Agent ${name} could not be kept after the host restarted: ${why}. Its Manager seat record was dropped, so \`cotal wake\` cannot reopen it.`;
}

function directory(space: string, validatedInstanceId: string): string[] {
  return [".cotal", "host-restart-drops", spaceSegment(space), validatedInstanceId];
}

function fileName(name: string): string {
  return `${createHash("sha256").update(name).digest("hex")}.json`;
}

/** Record only a refusal for wake discovery. A live or held record still takes precedence. */
export function rememberHostRestartDrop(root: string, space: string, instanceId: string, { name, ...drop }: HostRestartDrop): void {
  const dir = ensureDirNoSymlink(root, ...directory(space, assertLifecycleToken(instanceId, "manager instance")));
  writeSecretFileAtomic(join(dir, fileName(name)), `${JSON.stringify(diagnosis.parse(drop))}\n`);
}

function existingDropPath(root: string, space: string, validatedInstanceId: string, name: string): string | undefined {
  assertValidName(name);
  const dir = realDirNoSymlink(root, ...directory(space, validatedInstanceId));
  if (dir) return join(dir, fileName(name));
}

export function readHostRestartDrop(root: string, space: string, instanceId: string, name: string): HostRestartDrop | undefined {
  const path = existingDropPath(root, space, assertLifecycleToken(instanceId, "manager instance"), name);
  const text = path === undefined ? undefined : readOwnedPrivateFile(path);
  if (text !== undefined) return { name, ...diagnosis.parse(JSON.parse(text)) };
}

/** A new lifecycle supersedes any restart refusal attached to the old one. */
export function clearSupersededHostRestartDrop(root: string, space: string, instanceId: string, name: string, lifecycleUid: string): void {
  try {
    assertLifecycleToken(instanceId, "manager instance");
  } catch { return; }
  try {
    const path = existingDropPath(root, space, instanceId, name);
    if (path === undefined) return;
    const text = readOwnedPrivateFile(path);
    if (text !== undefined && diagnosis.parse(JSON.parse(text)).lifecycleUid !== lifecycleUid) unlinkFileNoFollow(path);
  } catch (error) {
    console.error(`! ${name}: its former wake refusal could not be cleared (${rejectionText(error)})`);
  }
}
