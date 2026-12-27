import { readSeatSkillReport, type readRemoteSelection } from "@cotal-ai/workspace";
import type { SkillReportState } from "@cotal-ai/core/agent-selection";

const reasons: Partial<Record<SkillReportState, string>> = {
  waiting: "The application is still in a turn.",
  unconfirmed: "The application did not confirm the changed skill list.",
  "needs-restart": "This application version needs a restart to change its skill list.",
  failed: "The application refused the changed skill list.",
};

const applications = new Map([
  ["claude", "Claude Code"], ["codex", "Codex"], ["opencode", "OpenCode"], ["pi", "Pi"], ["hermes", "Hermes"], ["jcode", "Jcode"],
]);

export function skillSelectionReply(dir: string, app: string, { stored, skills }: ReturnType<typeof readRemoteSelection>) {
  const { selection, touched } = stored;
  const result = () => ({ selection });
  let report;
  try { report = readSeatSkillReport(dir); }
  catch (error) { console.error("The agent skill report could not be read:", error); return result(); }
  if (!report || report.revision > selection.revision || report.applied > report.revision) return result();
  if (report.reason) console.error("The application reported a skill problem:", report.reason);
  const known = new Set(skills.keys());
  for (const key of Object.keys(touched)) {
    const name = /^(?:skill:[a-z0-9-]+\/|model-skill:)([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(key)?.[1];
    if (name) known.add(name);
  }
  const rows = new Map<string, { name: string; from: "managed" | "other" | "unknown"; package?: string; version?: string }>();
  for (const { name, from } of report.skills) {
    if (!known.has(name)) continue;
    const pin = from === "managed" && report.applied === selection.revision ? skills.get(name) : undefined;
    rows.set(`${from}:${name}`, { name, from, ...(pin ? { package: pin.package, version: pin.version } : {}) });
  }
  const { revision, applied, state, checkedAt } = report;
  const reason = reasons[state];
  return { selection, report: {
    revision, applied, state, ...(reason ? { reason } : {}), harness: applications.get(app) ?? "Agent application", skills: [...rows.values()], checkedAt,
  } };
}
