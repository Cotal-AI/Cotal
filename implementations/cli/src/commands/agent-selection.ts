import { readdirSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { rejectionText, type Command, type FlagValues, type ParsedArgs } from "@cotal-ai/core";
import { selectedSkills, type AgentSelection, type ChoiceValue, type SelectedSkills, type SelectionChange, type SkillReport } from "@cotal-ai/core/agent-selection";
import {
  canonicalRoot, changeSeatSkills, CommandFailure, daemonManagerFolder, findCotalRoot, homeCotalDir, jsonFlag, localSkillAgents, operatingModelChange,
  parsePackageReference, pinSkillReferences, plainFlag, presentationOf, readMeshRegistry, readPreparedSpaces,
  readSeatSelection, readSeatSkillReport, spaceFromSegment, storedPackage, writeResult, type Report,
} from "@cotal-ai/workspace";

const flags = [
  { name: "space", type: "string", value: "<space>", description: "Choose a local space if the name is shared" },
  { name: "add", type: "string", multiple: true, value: "<ref>", description: "Choose a package or skill" },
  { name: "remove", type: "string", multiple: true, value: "<package[/skill]>", description: "Switch off a package or skill" },
  { name: "operating-model", type: "string", value: "<ref>", description: "Choose an Operating Model package" },
  { name: "role", type: "string", value: "<role>", description: "Choose a role in the Operating Model" },
  { name: "no-operating-model", type: "boolean", description: "Leave the Operating Model" },
  { name: "set", type: "string", multiple: true, value: "<name=value>", description: "Answer a question in the Operating Model" },
  { name: "choose", type: "string", multiple: true, value: "<name=value>", description: "Set a choice in the Operating Model" },
  { name: "limit", type: "string", multiple: true, value: "<text>", description: "Add a standing limit" },
  { name: "from", type: "string", value: "<revision>", description: "Change from a revision you have read" },
  jsonFlag, plainFlag,
] as const;
type Values = FlagValues<typeof flags>;

function usage(message: string): never { throw new CommandFailure("refused", "USAGE_INVALID", message); }

function entries<T>(args: string[] | undefined, read: (text: string) => T): Record<string, T> | undefined {
  return args && Object.fromEntries(args.map((arg) => {
    const pair = /^([a-z][a-zA-Z0-9]*)=([\s\S]*)$/.exec(arg);
    if (!pair) return usage("write each answer as name=value");
    return [pair[1]!, read(pair[2]!)];
  }));
}

function choiceValue(text: string): ChoiceValue {
  if (text === "true" || text === "false") return text === "true";
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text) && Number.isFinite(Number(text))) return Number(text);
  return text;
}

/** The folders the background service runs its spaces from. No mesh record names them. */
function serviceRoots(): string[] {
  const home = homeCotalDir();
  try { return readdirSync(join(home, "daemon")).filter((name) => spaceFromSegment(name) !== undefined).map((name) => daemonManagerFolder(name, home)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

function skillAgent(name: string, space?: string) {
  const damaged: unknown[] = [];
  let service: string[] = [];
  try { service = serviceRoots(); } catch (error) { damaged.push(error); }
  const roots = new Set([findCotalRoot(), ...readMeshRegistry().entries.map((entry) => entry.root), ...readPreparedSpaces().spaces.map((entry) => entry.root), ...service].map(canonicalRoot));
  const found = [...roots].flatMap((root) => {
    try { return localSkillAgents(root, name, space); }
    catch (error) { damaged.push(error); return []; }
  });
  if (!found.length && damaged.length) throw new CommandFailure("failed", "OPERATION_FAILED", `${name}: ${rejectionText(damaged[0])}`);
  if (!found.length) throw new CommandFailure("refused", "TARGET_NOT_FOUND", `${name} has no skill list on this computer`);
  if (found.length > 1) throw new CommandFailure("refused", "TARGET_AMBIGUOUS", `${name} matches more than one local agent (${found.map((agent) => `${agent.space}: ${agent.lifecycleUid}`).join(", ")}); choose its space with --space`);
  return found[0]!;
}

function addTo(before: SelectedSkills[], requested: SelectedSkills[]): SelectedSkills[] {
  return requested.map((next) => {
    const current = before.find((entry) => entry.package === next.package && entry.checksum === next.checksum);
    if (!current || !next.only) return next;
    return { ...next, only: current.only && [...new Set([...current.only, ...next.only])] };
  });
}

function makeChange(current: AgentSelection, values: Values): SelectionChange {
  const model = values["operating-model"];
  const named = values.add ? pinSkillReferences(values.add) : [];
  const add = values.add ? addTo(current.skills, named) : undefined;
  const picked = add ? [...current.skills.filter((entry) => !add.some((next) => next.package === entry.package)), ...add] : current.skills;
  const requested = model && values.role ? operatingModelChange({ use: model, role: values.role }, { ...current, skills: picked }) : undefined;
  const valuesSet = entries(values.set, (text) => text);
  const modelNow = values["no-operating-model"] ? null : requested?.operatingModel ?? current.operatingModel;
  const pkg = values.choose && modelNow ? storedPackage(modelNow) : undefined;
  const choices = values.choose && Object.fromEntries(Object.entries(entries(values.choose, (text) => text)!).map(([name, text]) => {
    const definitions = pkg?.operatingModel?.choices;
    const definition = definitions && Object.hasOwn(definitions, name) ? definitions[name] : undefined;
    return [name, typeof definition?.default === "string" ? text : choiceValue(text)];
  }));
  const remove = values.remove?.map((ref) => {
    const parsed = parsePackageReference(ref);
    if (parsed.version !== undefined) return usage("use --remove with a package or package/skill, without a version");
    return { package: parsed.package, skill: parsed.skill };
  });
  const added = new Map((add ?? []).map((entry) => [entry.package, entry]));
  for (const entry of requested?.add ?? []) added.set(entry.package, entry);
  // Only what this command itself chooses can contradict it. A skill the agent had before can go.
  const uses = requested?.operatingModel ? storedPackage(requested.operatingModel)?.operatingModel?.uses ?? [] : [];
  const chosen = [...named, ...uses.map((use) => ({ package: use.package, only: use.skills }))];
  for (const { package: name, skill } of remove ?? []) {
    if (chosen.some((entry) => entry.package === name && (!skill || !entry.only || entry.only.includes(skill))))
      usage(`the same change cannot both choose and switch off ${name}${skill ? `/${skill}` : ""}`);
  }
  return {
    ...(added.size ? { add: [...added.values()] } : {}), ...(remove ? { remove } : {}),
    ...(values["no-operating-model"] ? { operatingModel: null } : requested ? { operatingModel: requested.operatingModel } : {}),
    ...(valuesSet ? { values: valuesSet } : {}), ...(choices ? { choices } : {}),
    ...(values.limit ? { limits: [...current.limits, ...values.limit.map((text) => ({ text }))] } : {}),
  };
}

const skillNames = (selection: AgentSelection) => selectedSkills(selection, storedPackage).map(({ skill }) => skill.name);

async function waitForReport(dir: string, revision: number): Promise<SkillReport | undefined> {
  const end = performance.now() + 10_000;
  let report = readSeatSkillReport(dir);
  while (performance.now() < end && !(report && report.revision >= revision && ["listed", "needs-restart", "failed"].includes(report.state))) {
    await delay(Math.min(100, Math.max(0, end - performance.now())));
    report = readSeatSkillReport(dir);
  }
  return report;
}

function removalState(name: string, revision: number, report?: SkillReport): string {
  if (!report || report.revision !== revision) return "Removal not confirmed";
  if (report.applied < revision) {
    if (report.state === "needs-restart") return "Still available: this version cannot remove it live";
    if (report.state === "failed") return "Removal failed";
    if (report.state === "waiting") return "Removing";
  }
  const copies = report.skills.filter((skill) => skill.name === name);
  if (copies.some(({ from }) => from === "managed")) return "Still listed";
  if (report.state !== "listed" || report.applied !== revision || copies.some(({ from }) => from === "unknown")) return "Removal not confirmed";
  return copies.length ? "Personal copy still available" : "Skill no longer available";
}

type SelectionResult = { selection: AgentSelection; report: SkillReport | null; removals: { name: string; state: string }[]; guidanceChanged: boolean };

function selectionReport({ selection, report, removals, guidanceChanged }: SelectionResult): Report {
  const model = selection.operatingModel;
  const lines = report?.skills.map(({ name, from, path }) => `${name}${from === "other" ? " (personal copy)" : from === "unknown" ? " (source unknown)" : ""}${path ? `: ${path}` : ""}`) ?? [];
  return { sections: [
    { title: `Selection for ${selection.agent}`, blocks: [{ kind: "fields", rows: [
      ["Revision", String(selection.revision)], ["Operating Model", model ? `${model.package}@${model.version}` : "None"], ["Role", model?.role ?? "None"],
      ["Skills", selection.skills.map((skill) => `${skill.package}@${skill.version}${skill.only ? ` (${skill.only.join(", ")})` : ""}`).join(", ") || "None"],
    ] }] },
    { title: "Skills reported by the application", blocks: [
      { kind: "fields", rows: report ? [["Application", report.harness], ["State", report.state], ["Revision", String(report.revision)], ["Applied revision", String(report.applied)], ["Checked", new Date(report.checkedAt).toISOString()], ...(report.reason ? [["Reason", report.reason] as [string, string]] : [])] : [["State", "No report yet"]] },
      { kind: "lines", lines: [...lines, ...removals.map(({ name, state }) => `${name}: ${state}`), ...(guidanceChanged ? ["The new way of working starts with the agent's next conversation."] : [])] },
    ] },
  ] };
}

async function run(args: ParsedArgs): Promise<void> {
  const [mode, name, ...extra] = args.positionals;
  if (mode !== "selection" || !name?.trim() || extra.length) return usage("use `cotal agent selection <agent>`");
  const values = args.values as Values;
  const presentation = presentationOf(values);
  const from = values.from === undefined ? undefined : Number(values.from);
  if (from !== undefined && (!/^\d+$/.test(values.from!) || !Number.isSafeInteger(from))) return usage("--from needs a nonnegative revision number");
  const model = values["operating-model"], role = values.role;
  if ((model === undefined) !== (role === undefined) || model !== undefined && (!model.trim() || !role?.trim() || values["no-operating-model"]))
    return usage("use --operating-model <ref> and --role <role> together, or use --no-operating-model");
  if (values.limit?.some((text) => !text.trim())) return usage("--limit needs nonempty text");
  const target = skillAgent(name, values.space);
  try {
    const saved = readSeatSelection(target.dir);
    if (!saved || saved.agent !== name) throw new Error(`cannot find ${name}'s selection in ${target.dir}`);
    let selection: AgentSelection = saved;
    let before: string[] = [];
    let guidanceChanged = false;
    let report: SkillReport | undefined;
    let reportProblem: string | undefined;
    if ([values.add, values.remove, values["operating-model"], values["no-operating-model"], values.set, values.choose, values.limit].some(Boolean)) {
      const changed = changeSeatSkills(target.dir, from, (current) => {
        if (current.agent !== name) throw new Error(`the skill list no longer belongs to ${name}`);
        selection = current;
        before = skillNames(current);
        return makeChange(current, values);
      });
      if (!changed.ok) throw new CommandFailure("refused", changed.refusal.reason === "stale" ? "CONFLICT" : "USAGE_INVALID", changed.refusal.message, { native: { detail: changed.refusal } });
      guidanceChanged = JSON.stringify(selection.operatingModel) !== JSON.stringify(changed.stored.selection.operatingModel) || Boolean(values.set || values.choose || values.limit);
      selection = changed.stored.selection;
      try { report = await waitForReport(target.dir, selection.revision); }
      catch (error) { reportProblem = `The selection was saved. The application's report could not be read: ${rejectionText(error)}`; }
    } else {
      if (from !== undefined) return usage("--from needs a change to the selection");
      report = readSeatSkillReport(target.dir);
    }
    const wanted = before.length ? new Set(skillNames(selection)) : new Set<string>();
    const removals = before.filter((skill) => !wanted.has(skill)).map((skill) => ({ name: skill, state: removalState(skill, selection.revision, report) }));
    writeResult(presentation, {
      command: "agent", target: { name, space: target.space, lifecycleUid: target.lifecycleUid }, result: { selection, report: report ?? null, removals, guidanceChanged },
      ...(reportProblem ? { completeness: "partial", warnings: [{ code: "SKILL_REPORT_UNREADABLE", target: { name, space: target.space }, message: reportProblem }] } : {}),
    }, selectionReport);
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    throw new CommandFailure("failed", "OPERATION_FAILED", `${name}: ${rejectionText(error)}`);
  }
}

const examples = [
  { command: "cotal agent selection alice", note: "Show what alice uses and what its application reports" },
  { command: "cotal agent selection alice --add review-skills", note: "Add a package" },
  { command: "cotal agent selection alice --remove review-skills", note: "Take a package away" },
];

export const agentSelectionCommand: Command = {
  kind: "command", name: "agent", group: "Agents", summary: "Read or change an agent's skill selection",
  prepareMeshTarget: false, reads: true, outputs: ["json", "plain"], flags, positionals: "selection <agent>", examples,
  subcommands: [{ name: "selection", flagNames: flags.map(({ name }) => name), summary: "Read or change a local agent's selection", usage: "cotal agent selection <agent> [options]", examples, reads: true, outputs: ["json", "plain"] }],
  run,
};
