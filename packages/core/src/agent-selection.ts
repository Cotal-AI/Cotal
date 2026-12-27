/**
 * The list that says which skills and which Operating Model one agent should have, the view a
 * connector applies, and the report of what the harness offers. The rules for changing a list are
 * pure functions here, so the command line, a Manager and a hosted page change it the same way.
 *
 * A list never carries a permission. Choosing a package gives no access, and leaving one takes none.
 */
import type { OperatingModel, PackageSkill, SkillPackage } from "./skill-package.js";

export const SELECTION_FORMAT = "cotal-selection/v1";
export const SKILL_VIEW_FORMAT = "cotal-skill-view/v1";
export const SKILL_REPORT_FORMAT = "cotal-skill-report/v1";

/** One exact package: a version never changes after it is published, and the checksum proves it. */
export interface PackagePin {
  package: string;
  version: string;
  checksum: string;
}

export interface SelectedSkills extends PackagePin {
  /** The chosen library skills. Absent means every library skill of the package. */
  only?: string[];
}

export type ChoiceValue = string | number | boolean;

export interface AgentSelection {
  format: typeof SELECTION_FORMAT;
  agent: string;
  /** Raised by one with every accepted change. */
  revision: number;
  operatingModel: (PackagePin & { role: string }) | null;
  skills: SelectedSkills[];
  /** Answers to the Operating Model's questions, by value name. */
  values: Record<string, string>;
  choices: Record<string, ChoiceValue>;
  /** Limits the owner set for this agent. They belong to the agent and stay when a package goes. */
  limits: { text: string; responsible?: string }[];
}

/** A list with what is needed to judge a change that started from an older revision. */
export interface StoredSelection {
  selection: AgentSelection;
  /** The revision that last changed a part, by `skill:<package>/<name>`, `model` or `answers`. */
  touched: Record<string, number>;
}

/** What one change asks for. Parts it does not name stay as they are. */
export interface SelectionChange {
  /** Choose these packages. An entry replaces the agent's earlier entry of the same package. */
  add?: SelectedSkills[];
  /** Switch off a whole package, or one skill of it. */
  remove?: { package: string; skill?: string }[];
  /** Choose an Operating Model and role, or leave the current one with `null`. */
  operatingModel?: AgentSelection["operatingModel"];
  values?: Record<string, string>;
  choices?: Record<string, ChoiceValue>;
  limits?: AgentSelection["limits"];
}

export type SelectionRefusal =
  | { reason: "stale"; message: string; revision: number }
  | { reason: "unknown-package" | "unknown-skill" | "duplicate-skill" | "replaced-package" | "missing-value" | "role" | "nothing-to-change" | "size"; message: string };

export type SelectionResult = { ok: true; stored: StoredSelection } | { ok: false; refusal: SelectionRefusal };

/** Finds the package a pin names. A pin whose checksum does not match finds nothing. */
export type PackageLookup = (pin: PackagePin) => SkillPackage | undefined;

export function emptySelection(agent: string): StoredSelection {
  return { selection: { format: SELECTION_FORMAT, agent, revision: 0, operatingModel: null, skills: [], values: {}, choices: {}, limits: [] }, touched: {} };
}

/** One skill an agent should have, with the package it comes from. */
export interface SelectedSkill {
  skill: PackageSkill;
  pin: PackagePin;
}

class Refused extends Error {
  constructor(readonly refusal: SelectionRefusal) { super(refusal.message); }
}

const refuse = (reason: Exclude<SelectionRefusal["reason"], "stale">, message: string): never => { throw new Refused({ reason, message }); };
const unknownSkill = (pin: PackagePin, name: string): never => refuse("unknown-skill", `the package ${pin.package}@${pin.version} has no skill called ${name}`);
const libraryOf = (pkg: SkillPackage): PackageSkill[] => pkg.skills.filter((skill) => !skill.operatingModel);
const pinOf = ({ package: name, version, checksum }: PackagePin): PackagePin => ({ package: name, version, checksum });

function packageOf(lookup: PackageLookup, pin: PackagePin): SkillPackage {
  return lookup(pin) ?? refuse("unknown-package", `the package ${pin.package}@${pin.version} with checksum ${pin.checksum} is not on this computer`);
}

/** Every skill the list gives the agent: chosen library skills, then the role's own skills. Two skills
 *  of one name are refused, because a harness would offer only one of them. */
export function selectedSkills(selection: AgentSelection, lookup: PackageLookup): SelectedSkill[] {
  assertNoReplacedPackage(selection, lookup);
  const found = new Map<string, SelectedSkill>();
  const take = (pin: PackagePin, skill: PackageSkill) => {
    const other = found.get(skill.name);
    if (other) refuse("duplicate-skill", `${other.pin.package} and ${pin.package} both bring a skill called ${skill.name}; choose one of them`);
    found.set(skill.name, { skill, pin: pinOf(pin) });
  };
  for (const entry of selection.skills) {
    const library = libraryOf(packageOf(lookup, entry));
    for (const name of entry.only ?? library.map((skill) => skill.name))
      take(entry, library.find((skill) => skill.name === name) ?? unknownSkill(entry, name));
  }
  if (selection.operatingModel) {
    const pkg = packageOf(lookup, selection.operatingModel);
    const own = new Set(roleOf(pkg, selection.operatingModel.role).skills);
    for (const skill of pkg.skills) if (skill.operatingModel && own.has(skill.name)) take(selection.operatingModel, skill);
  }
  return [...found.values()];
}

/** A package and the one it takes the place of do the same jobs under other names. */
function assertNoReplacedPackage(selection: AgentSelection, lookup: PackageLookup): void {
  const pins = [...selection.skills, ...(selection.operatingModel ? [selection.operatingModel] : [])];
  const names = new Set(pins.map((pin) => pin.package));
  for (const pin of pins)
    for (const other of packageOf(lookup, pin).replaces)
      if (names.has(other)) refuse("replaced-package", `${pin.package} takes the place of ${other}; choose one of them`);
}

function modelOf(pkg: SkillPackage): OperatingModel {
  return pkg.operatingModel ?? refuse("role", `the package ${pkg.name}@${pkg.version} holds no Operating Model`);
}

function roleOf(pkg: SkillPackage, role: string): OperatingModel["roles"][string] {
  const { roles } = modelOf(pkg);
  if (!Object.hasOwn(roles, role)) refuse("role", `the Operating Model ${pkg.name} has the roles ${Object.keys(roles).join(", ")}, not ${role}`);
  return roles[role]!;
}

/** The questions the agent's role still leaves open. */
export function missingValues(selection: AgentSelection, pkg: SkillPackage): { name: string; ask: string }[] {
  if (!selection.operatingModel) return [];
  const { role } = selection.operatingModel;
  return Object.entries(modelOf(pkg).values)
    .filter(([name, value]) => value.neededBy.includes(role) && (!Object.hasOwn(selection.values, name) || !selection.values[name]!.trim()))
    .map(([name, value]) => ({ name, ask: value.ask }));
}

function removeSkills(selection: AgentSelection, remove: NonNullable<SelectionChange["remove"]>, lookup: PackageLookup): void {
  for (const { package: name, skill } of remove) {
    const entry = selection.skills.find((item) => item.package === name);
    if (!entry) continue;
    const all = entry.only ?? libraryOf(packageOf(lookup, entry)).map((item) => item.name);
    const gone = skill === undefined ? all : all.filter((item) => item === skill);
    const left = all.filter((item) => !gone.includes(item));
    if (left.length && gone.length) entry.only = left;
    else if (!left.length) selection.skills = selection.skills.filter((item) => item !== entry);
  }
}

function addSkills(selection: AgentSelection, add: NonNullable<SelectionChange["add"]>, lookup: PackageLookup): void {
  for (const wanted of add) {
    if (wanted.only && !wanted.only.length) refuse("unknown-skill", `choose at least one skill of ${wanted.package}, or the whole package`);
    const library = libraryOf(packageOf(lookup, wanted)).map((skill) => skill.name);
    for (const name of wanted.only ?? []) if (!library.includes(name)) unknownSkill(wanted, name);
    const entry: SelectedSkills = { ...pinOf(wanted), ...(wanted.only ? { only: [...new Set(wanted.only)] } : {}) };
    const before = selection.skills.find((item) => item.package === wanted.package);
    selection.skills = before ? selection.skills.map((item) => item === before ? entry : item) : [...selection.skills, entry];
  }
}

/** The skills whose choice or text differs between two lists. Only those count as touched, so choosing
 *  one more skill of a package does not stand in the way of switching off another. */
function changedSkills(before: SelectedSkills[], after: SelectedSkills[], lookup: PackageLookup): string[] {
  const names = (entry?: SelectedSkills) => new Set(entry ? entry.only ?? libraryOf(packageOf(lookup, entry)).map((skill) => skill.name) : []);
  return [...new Set([...before, ...after].map((entry) => entry.package))].flatMap((name) => {
    const [was, is] = [before, after].map((entries) => entries.find((entry) => entry.package === name));
    if (JSON.stringify(was) === JSON.stringify(is)) return [];
    const [had, has] = [names(was), names(is)];
    return [...new Set([...had, ...has])].filter((skill) => was?.checksum !== is?.checksum || had.has(skill) !== has.has(skill)).map((skill) => `skill:${name}/${skill}`);
  });
}

function changeAnswers(selection: AgentSelection, change: SelectionChange, changed: Set<string>): void {
  if (change.operatingModel !== undefined) {
    const model = change.operatingModel === null ? null : { ...pinOf(change.operatingModel), role: change.operatingModel.role };
    const before = selection.operatingModel;
    if (model?.checksum !== before?.checksum || model?.role !== before?.role) changed.add("model");
    selection.operatingModel = model;
  }
  const values = { ...selection.values, ...change.values };
  const choices = { ...selection.choices, ...change.choices };
  for (const [name, value] of Object.entries(choices))
    if (typeof value === "number" && !Number.isFinite(value)) refuse("missing-value", `the choice ${name} must be a finite number`);
  const limits = change.limits ?? selection.limits;
  if (JSON.stringify([values, choices, limits]) !== JSON.stringify([selection.values, selection.choices, selection.limits])) changed.add("answers");
  Object.assign(selection, { values, choices, limits });
}

function assertOperatingModel(selection: AgentSelection, lookup: PackageLookup): void {
  if (!selection.operatingModel) return;
  const pkg = packageOf(lookup, selection.operatingModel);
  roleOf(pkg, selection.operatingModel.role);
  const missing = missingValues(selection, pkg);
  if (missing.length) refuse("missing-value", `the role ${selection.operatingModel.role} needs an answer: ${missing.map(({ name, ask }) => `${name} (${ask})`).join(", ")}`);
  for (const [name, value] of Object.entries(selection.choices)) {
    const choice = Object.hasOwn(modelOf(pkg).choices, name) ? modelOf(pkg).choices[name]! : undefined;
    if (choice && typeof value !== typeof choice.default) refuse("missing-value", `the choice ${name} must be a ${typeof choice.default}`);
    if (choice?.allowed && !choice.allowed.includes(value as string)) refuse("missing-value", `the choice ${name} must be one of ${choice.allowed.join(", ")}`);
    if (choice?.minimum !== undefined && (value as number) < choice.minimum) refuse("missing-value", `the choice ${name} must be at least ${choice.minimum}`);
  }
}

/** Whether a change only switches chosen skills off, clears the Operating Model, or both. */
export function onlyTakesAway(change: SelectionChange): boolean {
  const { remove, operatingModel, ...rest } = change;
  return (remove !== undefined || operatingModel === null) && !operatingModel && Object.values(rest).every((value) => value === undefined);
}

export const MAX_SELECTION_BYTES = 64 * 1024;

function recentSubtraction(current: StoredSelection, from: number, change: SelectionChange, changed: Set<string>): string | undefined {
  const recent = (key: string) => !Object.hasOwn(current.touched, key) || current.touched[key]! > from;
  const updated = [...changed].find(recent);
  if (updated) return updated;
  if (change.operatingModel === null && recent("model")) return "model";
  for (const { package: name, skill } of change.remove ?? []) {
    if (skill !== undefined) {
      const key = `skill:${name}/${skill}`;
      if (recent(key)) return key;
      continue;
    }
    if (current.selection.skills.some((entry) => entry.package === name)) continue;
    const recorded = Object.keys(current.touched).filter((key) => key.startsWith(`skill:${name}/`));
    const updated = recorded.find(recent);
    if (updated || !recorded.length) return updated ?? name;
  }
  return undefined;
}

function stale(revision: number, from: number, part?: string): SelectionResult {
  const what = part ? ` and ${part.replace(/^skill:/, "")} was chosen again since` : "";
  return { ok: false, refusal: { reason: "stale", revision, message: `the list is at revision ${revision}, this change started from revision ${from}${what}; read the list again` } };
}

/**
 * Apply one change. `from` is the revision the change was made against. A change against an older
 * revision is refused, with one exception: it only takes away ({@link onlyTakesAway}), and the record
 * shows for every item that it was last chosen at or before `from`. Nothing is merged silently.
 */
export function changeSelection(current: StoredSelection, from: number, change: SelectionChange, lookup: PackageLookup): SelectionResult {
  const revision = current.selection.revision;
  if (from > revision || (from < revision && !onlyTakesAway(change))) return stale(revision, from);
  const selection = structuredClone(current.selection);
  const changed = new Set<string>();
  try {
    if (change.add) addSkills(selection, change.add, lookup);
    // Last, so what a change takes away is gone whatever else it names.
    if (change.remove) removeSkills(selection, change.remove, lookup);
    for (const skill of changedSkills(current.selection.skills, selection.skills, lookup)) changed.add(skill);
    changeAnswers(selection, change, changed);
    if (from < revision) {
      const recent = recentSubtraction(current, from, change, changed);
      if (recent) return stale(revision, from, recent);
    }
    if (!changed.size) refuse("nothing-to-change", "the list already says that");
    selectedSkills(selection, lookup);
    assertOperatingModel(selection, lookup);
    selection.revision += 1;
    if (new TextEncoder().encode(JSON.stringify(selection)).byteLength > MAX_SELECTION_BYTES) refuse("size", "the list is larger than 64 KiB");
  } catch (error) {
    if (error instanceof Refused) return { ok: false, refusal: error.refusal };
    throw error;
  }
  const touched = { ...current.touched };
  for (const part of changed) touched[part] = selection.revision;
  if (changed.has("model")) for (const model of [current.selection.operatingModel, selection.operatingModel]) {
    if (model) for (const name of lookup(model)?.operatingModel?.roles[model.role]?.skills ?? []) touched[`model-skill:${name}`] ??= selection.revision;
  }
  return { ok: true, stored: { selection, touched } };
}

/** The standing text a role gets at the start of a conversation: the role's guidance with the owner's
 *  answers filled in, then the limits, which stay whatever package is chosen. */
export function standingGuidance(selection: AgentSelection, lookup: PackageLookup, readText: (pin: PackagePin, path: string) => string): string | undefined {
  const parts: string[] = [];
  if (selection.operatingModel) {
    assertOperatingModel(selection, lookup);
    const pkg = packageOf(lookup, selection.operatingModel);
    const { role } = selection.operatingModel;
    const { choices, values } = modelOf(pkg);
    // Only an answer to a question of this role counts. One given for another role or model stays out.
    const asked = Object.entries(selection.values).filter(([name]) => Object.hasOwn(values, name) && values[name]!.neededBy.includes(role));
    const answers: Record<string, ChoiceValue> = { ...Object.fromEntries(Object.entries(choices).map(([name, { default: value }]) => [name, value])), ...selection.choices, ...Object.fromEntries(asked) };
    const own = readText(selection.operatingModel, roleOf(pkg, role).guidance)
      .replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (whole, name: string) => Object.hasOwn(answers, name) ? String(answers[name]) : whole).trim();
    if (own) parts.push(own);
  }
  if (selection.limits.length)
    parts.push(["Limits set for you:", ...selection.limits.map(({ text, responsible }) => `- ${text}${responsible ? ` (${responsible} decides)` : ""}`)].join("\n"));
  return parts.length ? parts.join("\n\n") : undefined;
}

/** One skill as a connector hands it to its harness. */
export interface SkillViewEntry extends PackagePin {
  name: string;
  description: string;
  /** Absolute path of the skill's own folder, which holds `SKILL.md`. Its files never change. */
  path: string;
}

/** What a running agent should offer. The whole set each time, never a difference. */
export interface SkillView {
  format: typeof SKILL_VIEW_FORMAT;
  revision: number;
  /** Absolute folder every managed skill lives in, whether it is still chosen or not. */
  store: string;
  skills: SkillViewEntry[];
}

/** One skill the harness itself lists. */
export interface ReportedSkill {
  name: string;
  /** `managed` when it is one of the view's skills, `other` when it comes from somewhere else, such as
   *  a person's own folder, `unknown` when the harness does not say where it comes from. */
  from: "managed" | "other" | "unknown";
  path?: string;
}

/**
 * - `waiting`: the change reached the agent, which is in a turn.
 * - `listed`: the harness's own list shows the change.
 * - `unconfirmed`: the harness took the change, and its list could not be read or does not show it.
 * - `needs-restart`: this harness version cannot make the change while it runs. The old set stays.
 * - `failed`: the harness refused the change. The old set stays.
 */
export type SkillReportState = "waiting" | "listed" | "unconfirmed" | "needs-restart" | "failed";

export interface SkillReport {
  format: typeof SKILL_REPORT_FORMAT;
  /** The view's revision this report is about. */
  revision: number;
  /** The last revision the harness runs with. */
  applied: number;
  state: SkillReportState;
  reason?: string;
  harness: string;
  skills: ReportedSkill[];
  /** When the harness's list was read, in milliseconds. */
  checkedAt: number;
}

/** Compare a view with the harness's own list. A skill that is gone from the view and still offered
 *  under the same name is reported with where it comes from, because it is then another copy. */
export function reportSkills(view: SkillView, listed: readonly { name: string; path?: string; other?: true }[], managed: (path: string) => boolean,
  samePath: (actual: string, wanted: string) => boolean = (actual, wanted) => actual === wanted, earlier: ReadonlySet<string> = new Set()): { skills: ReportedSkill[]; missing: string[]; left: string[] } {
  const wanted = new Map(view.skills.map((skill) => [skill.name, skill.path]));
  const skills = listed.map(({ name, path, other }): ReportedSkill => ({ name, ...(path !== undefined ? { path } : {}), from: other ? "other" : path === undefined ? "unknown" : managed(path) ? "managed" : "other" }));
  const matches = (skill: ReportedSkill): boolean => {
    const expected = wanted.get(skill.name);
    return skill.from === "managed" && skill.path !== undefined && expected !== undefined && samePath(skill.path, expected);
  };
  return {
    skills,
    missing: [...wanted.keys()].filter((name) => !skills.some((skill) => skill.name === name && matches(skill))),
    // A program's own built-in skill can come without a path. It is a leftover only under a name we gave it before.
    left: skills.filter((skill) => skill.from === "unknown" ? earlier.has(skill.name) && !wanted.has(skill.name) : skill.from === "managed" && !matches(skill)).map((skill) => skill.name),
  };
}
