import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { parseAgentFileBytes, realDirNoSymlink, type AgentDef } from "@cotal-ai/core";
import { inlineSnapshotPath } from "./launch.js";
import type { ManagerResumeAgent } from "./manager.js";
import { readOwnedPrivateFileBytes } from "./resume.js";

type Effect = "allow" | "ask" | "deny";
export type InlineOpenCodePermission = Record<string, Effect | Record<string, Effect>>;
export const INLINE_OPENCODE_PERMISSION_MISSING = "the original OpenCode permission map was not saved in a supported form";

function rules(value: unknown): [string, unknown][] | undefined {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return;
  const entries = Object.entries(value);
  if (entries.length > 256 || entries.some(([key]) => !key || key.length > 1024 || /[\p{Cc}]/u.test(key) ||
      ["__proto__", "constructor", "prototype", "cotal_rules_end"].includes(key))) return;
  return entries;
}

const effect = (value: unknown): value is Effect => value === "allow" || value === "ask" || value === "deny";

/** Copy only the closed permission-map shape, leaving the insertion order of both levels intact. */
function copyInlineOpenCodePermission(value: unknown): InlineOpenCodePermission | undefined {
  const actions = rules(value);
  if (!actions) return;
  const copied: [string, Effect | Record<string, Effect>][] = [];
  for (const [action, permission] of actions) {
    if (effect(permission)) {
      copied.push([action, permission]);
      continue;
    }
    const patterns = rules(permission);
    if (!patterns || !patterns.every((entry): entry is [string, Effect] => effect(entry[1]))) return;
    copied.push([action, Object.fromEntries(patterns)]);
  }
  const map = Object.fromEntries(copied);
  if (Buffer.byteLength(JSON.stringify(map)) <= 32_768) return map;
}

export function inlineOpenCodePermissionForLaunch(connector: string, options: Record<string, unknown> | undefined): InlineOpenCodePermission | undefined {
  if (connector === "opencode" && options && Object.keys(options).length === 1 && Object.hasOwn(options, "permission"))
    return copyInlineOpenCodePermission(options.permission);
}

/** Only this imperative option has a local, replayable inline source. */
export function usesInlineOpenCodePermission(entry: ManagerResumeAgent): boolean {
  const { connector, source, unresolvedLaunchOptionKeys } = entry.launch;
  return connector === "opencode" && source.kind === "inline" &&
    unresolvedLaunchOptionKeys?.length === 1 && unresolvedLaunchOptionKeys[0] === "permission";
}

/** The snapshot can't be read or isn't a private file now. Nothing follows from that about what it held. */
export class UnreadSnapshotError extends Error {}

export function readInlineOpenCodePermission(root: string, entry: ManagerResumeAgent): {
  def: AgentDef; permission: InlineOpenCodePermission; text: string;
} {
  const { source } = entry.launch;
  const path = inlineSnapshotPath(root, entry.identity.lifecycleUid);
  const verified = "the original inline OpenCode snapshot path could not be verified", unread = "the original private inline OpenCode snapshot could not be read";
  let dir: string | null, bytes: Buffer | undefined;
  try { dir = realDirNoSymlink(root, ".cotal", "run", "inline"); }
  catch { throw new UnreadSnapshotError(verified); }
  if (resolve(source.configPath) !== resolve(path) || dir === null) throw new Error(verified);
  try { bytes = readOwnedPrivateFileBytes(path, true); }
  catch (error) { throw (error as NodeJS.ErrnoException).code === "ENOENT" ? new Error(unread) : new UnreadSnapshotError(unread); }
  if (!bytes) throw new UnreadSnapshotError(unread);
  if (createHash("sha256").update(bytes).digest("hex") !== source.configSha256)
    throw new Error("the inline OpenCode snapshot changed since launch");
  let def: AgentDef;
  try { def = parseAgentFileBytes(bytes, path); }
  catch { throw new Error("the original inline OpenCode snapshot could not be parsed"); }
  const permission = inlineOpenCodePermissionForLaunch(entry.launch.connector, def.launchOptions);
  if (!permission) throw new Error(INLINE_OPENCODE_PERMISSION_MISSING);
  return { def, permission, text: bytes.toString("utf8") };
}
