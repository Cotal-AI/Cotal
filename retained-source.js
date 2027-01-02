import { rejectionText } from "@cotal-ai/core";
import { loadTrustCheckedPersona, manifestPersonaLaunchOptionsRefusal, mergeLaunchOptions, personaSkillChoice, shippedPersonaReplaced } from "@cotal-ai/workspace";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { readClaudePermissionMode, usesClaudePermissionMode } from "./claude-permission-mode.js";
import { wakeLaunchOptions } from "./kept-launch-options.js";
import { launchSpecForRun } from "./launch.js";
import { readInlineOpenCodePermission, usesInlineOpenCodePermission } from "./inline-opencode-permission.js";
async function readWakeSource(config, instanceId, entry) {
  const changed = changedPersona(entry);
  if (changed) return { refusal: changed };
  let named;
  try {
    named = await wakeLaunchOptions(config, instanceId, entry);
  } catch (e) {
    return { refusal: rejectionText(e) };
  }
  if (!named) return readRetainedSource(config.workspaceRoot, config.space, entry, true);
  const read = readSource(config.workspaceRoot, config.space, entry, false);
  return "refusal" in read ? read : { ...read, launchOptions: mergeLaunchOptions(read.launchOptions, named), namedOptions: true };
}
function changedPersona({ launch: { source } }) {
  if (source.kind === "inline") return void 0;
  try {
    const now = lstatSync(source.configPath).isFile() ? createHash("sha256").update(readFileSync(source.configPath)).digest("hex") : void 0;
    if (now === source.configSha256 || now && shippedPersonaReplaced(source.configSha256, now)) return void 0;
  } catch (e) {
    if (e.code !== "ENOENT") return void 0;
  }
  return `put its original persona file back, or remove the agent and start a new one from the file you want. Changed or missing since its start: ${source.configPath}`;
}
function readRetainedSource(workspaceRoot, space, entry, forWake = false) {
  const read = readSource(workspaceRoot, space, entry, forWake);
  if ("refusal" in read || !usesClaudePermissionMode(entry)) return read;
  try {
    return { ...read, launchOptions: { ...read.launchOptions, ...readClaudePermissionMode(workspaceRoot, entry) } };
  } catch (e) {
    return { refusal: rejectionText(e) };
  }
}
function readSource(workspaceRoot, space, entry, forWake) {
  const { source } = entry.launch;
  const withSeatMode = (options) => entry.launch.connector === "claude" && (entry.launch.seatMode === "structured" || entry.launch.seatMode === "first-run-structured") ? { ...options, "seat-mode": "structured" } : options;
  if (source.kind !== "manifest") {
    try {
      if (forWake && usesInlineOpenCodePermission(entry)) {
        const { def, permission, text } = readInlineOpenCodePermission(workspaceRoot, entry);
        return { launchOptions: { permission }, skillChoice: personaSkillChoice(def), exact: false, inlineSnapshot: text };
      }
      const checked = loadTrustCheckedPersona(source.configPath, "agent");
      if (checked.refusal) return { refusal: checked.refusal };
      if (source.kind === "inline" && checked.def.launchOptions !== void 0)
        return { refusal: "the saved inline launch options can only be used on explicit wake" };
      return { launchOptions: withSeatMode(checked.def.launchOptions), skillChoice: personaSkillChoice(checked.def), exact: false };
    } catch (e) {
      return { refusal: rejectionText(e) };
    }
  }
  if (!source.runId)
    return { refusal: `retained manifest launch for ${entry.name} has no runId; refusing to guess a .cotal/run source` };
  let spec;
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
export {
  readRetainedSource,
  readWakeSource
};
