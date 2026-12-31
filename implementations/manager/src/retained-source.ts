/**
 * What the launch of a retained seat takes from its own source, read again each time: the launch spec of
 * its manifest run, or its persona file, with the options its start named beside it
 * (claude-permission-mode.ts, kept-launch-options.ts). A retained entry holds none of it, because launch options can carry a
 * value nobody meant to keep. The resume reads it before it launches, and a preserving cut
 * before it stops a seat that the resume could not start.
 */
import type { MeshLaunchAgent } from "@cotal-ai/core";
import { rejectionText } from "@cotal-ai/core";
import { loadTrustCheckedPersona, manifestPersonaLaunchOptionsRefusal, mergeLaunchOptions, personaSkillChoice, type SkillChoice } from "@cotal-ai/workspace";
import { readClaudePermissionMode, usesClaudePermissionMode } from "./claude-permission-mode.js";
import { wakeLaunchOptions } from "./kept-launch-options.js";
import { launchSpecForRun } from "./launch.js";
import type { ManagerConfig } from "./manager-config.js";
import { readInlineOpenCodePermission, usesInlineOpenCodePermission } from "./inline-opencode-permission.js";
import type { ManagerResumeAgent } from "./manager.js";

export interface RetainedSource {
  launchOptions?: Record<string, unknown>;
  /** What the source chooses for a seat that has no list of its own yet. */
  skillChoice: SkillChoice;
  /** The manifest declares `continuity: exact`. */
  exact: boolean;
  inlineSnapshot?: string;
  /** Options that the start request named are among {@link launchOptions}, so the checks of a start run on them again. */
  namedOptions?: true;
}

/** The source for a wake. What the start request named comes back over the source's own options, whole or not at all. */
export async function readWakeSource(config: Pick<ManagerConfig, "workspaceRoot" | "space" | "secrets">, instanceId: string, entry: ManagerResumeAgent): Promise<RetainedSource | { refusal: string }> {
  let named: Record<string, unknown> | undefined;
  try { named = await wakeLaunchOptions(config, instanceId, entry); }
  catch (e) { return { refusal: rejectionText(e) }; }
  if (!named) return readRetainedSource(config.workspaceRoot, config.space, entry, true);
  const read = readSource(config.workspaceRoot, config.space, entry, false);
  return "refusal" in read ? read : { ...read, launchOptions: mergeLaunchOptions(read.launchOptions, named), namedOptions: true };
}

export function readRetainedSource(workspaceRoot: string, space: string, entry: ManagerResumeAgent, forWake = false): RetainedSource | { refusal: string } {
  const read = readSource(workspaceRoot, space, entry, forWake);
  if ("refusal" in read || !usesClaudePermissionMode(entry)) return read;
  // The start request named the mode over the source's own options, so it comes back over them.
  try { return { ...read, launchOptions: { ...read.launchOptions, ...readClaudePermissionMode(workspaceRoot, entry) } }; }
  catch (e) { return { refusal: rejectionText(e) }; }
}

function readSource(workspaceRoot: string, space: string, entry: ManagerResumeAgent, forWake: boolean): RetainedSource | { refusal: string } {
  const { source } = entry.launch;
  const withSeatMode = (options: RetainedSource["launchOptions"]): RetainedSource["launchOptions"] =>
    entry.launch.connector === "claude" && (entry.launch.seatMode === "structured" || entry.launch.seatMode === "first-run-structured") ? { ...options, "seat-mode": "structured" } : options;
  if (source.kind !== "manifest") {
    try {
      if (forWake && usesInlineOpenCodePermission(entry)) {
        const { def, permission, text } = readInlineOpenCodePermission(workspaceRoot, entry);
        return { launchOptions: { permission }, skillChoice: personaSkillChoice(def), exact: false, inlineSnapshot: text };
      }
      const checked = loadTrustCheckedPersona(source.configPath, "agent");
      if (checked.refusal) return { refusal: checked.refusal };
      if (source.kind === "inline" && checked.def.launchOptions !== undefined)
        return { refusal: "the saved inline launch options can only be used on explicit wake" };
      return { launchOptions: withSeatMode(checked.def.launchOptions), skillChoice: personaSkillChoice(checked.def), exact: false };
    } catch (e) {
      return { refusal: rejectionText(e) };
    }
  }
  if (!source.runId)
    return { refusal: `retained manifest launch for ${entry.name} has no runId; refusing to guess a .cotal/run source` };
  let spec: MeshLaunchAgent | undefined;
  try {
    const run = launchSpecForRun(workspaceRoot, source.runId);
    if (run.space !== space)
      return { refusal: `retained launch spec space "${run.space}" does not match manager space "${space}"` };
    spec = run.agents.find((a) => a.name === source.requested);
  } catch (e) {
    return { refusal: rejectionText(e) };
  }
  if (!spec || spec.hash !== source.hash)
    return { refusal: `retained manifest agent ${source.requested} is missing or its hash changed; refusing same-principal resume` };
  const refusal = manifestPersonaLaunchOptionsRefusal(spec.personaPath, spec.launchOptions);
  return refusal ? { refusal } : { launchOptions: withSeatMode(spec.launchOptions), skillChoice: personaSkillChoice(spec), exact: spec.continuity === "exact" };
}
