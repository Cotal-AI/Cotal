/**
 * The skills of one agent on this computer. The list lives in the agent's own store, beside the view
 * its connector applies and the report the connector writes back. A restart, a sleep and a wake find
 * the same list, and the store goes when the agent is retired.
 */
import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { acquireLock, acquireLockAsync, assertLifecycleToken, ensureDirNoSymlink, realDirNoSymlink, rejectionText, writeSecretFileAtomic, type AgentDef, type LaunchSkills } from "@cotal-ai/core";
import {
  changeSelection, emptySelection, selectedSkills, standingGuidance, MAX_SELECTION_BYTES, SELECTION_FORMAT, SKILL_REPORT_FORMAT, SKILL_VIEW_FORMAT,
  type AgentSelection, type ChoiceValue, type PackageLookup, type PackagePin, type SelectedSkills, type SelectionChange, type SelectionResult, type SkillReport, type SkillView, type StoredSelection,
} from "@cotal-ai/core/agent-selection";
import type { SkillPackage } from "@cotal-ai/core/skill-package";
import { seatStoreDir } from "@cotal-ai/core/seat-store";
import { readLocalRecordSource } from "./local-record-source.js";
import { CommandFailure } from "./output.js";
import { parsePackageReference, pinPackage, prepareShippedCopies, resolvePackage, skillStoreDir, storedPackage, storedPackageDir, versionInRange } from "./skill-library.js";

/** What a persona, a template or a spawn chooses for a new agent, written by a person. */
export interface SkillChoice {
  /** Package references such as `brand-writing@1.3.0/write-from-a-brief`. */
  skills?: readonly string[];
  operatingModel?: { use: string; role: string; values?: Record<string, string>; choices?: Record<string, ChoiceValue> };
}

/** What a persona file chooses. `stacks: [coding]` means the shipped package of that name. */
export function personaSkillChoice(def: Pick<AgentDef, "stacks" | "skills" | "operatingModel"> | undefined): SkillChoice {
  return { skills: [...new Set([...(def?.stacks ?? []), ...(def?.skills ?? [])])], ...(def?.operatingModel ? { operatingModel: def.operatingModel } : {}) };
}

/** The agent's skill folder inside its own store. */
export function seatSkillsDir(workspaceRoot: string, lifecycleUid: string): string {
  return join(seatStoreDir(workspaceRoot, lifecycleUid), "skills");
}

const selectionPath = (dir: string) => join(dir, "selection.json");
const viewPath = (dir: string) => join(dir, "view.json");
const reportPath = (dir: string) => join(dir, "report.json");
const guidancePath = (dir: string) => join(dir, "guidance.md");
const agentPath = (dir: string) => join(dir, "agent.json");

const token = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const revision = z.number().int().nonnegative();
const pinFields = { package: token, version: z.string().min(1), checksum: z.string().regex(/^sha256:[a-f0-9]{64}$/) };
const storedSchema = z.strictObject({
  selection: z.strictObject({
    format: z.literal(SELECTION_FORMAT), agent: z.string().min(1), revision,
    operatingModel: z.strictObject({ ...pinFields, role: token }).nullable(),
    skills: z.array(z.strictObject({ ...pinFields, only: z.array(token).optional() })),
    values: z.record(z.string(), z.string()),
    choices: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    limits: z.array(z.strictObject({ text: z.string(), responsible: z.string().optional() })),
  }),
  touched: z.record(z.string(), revision),
});

const reportSchema = z.strictObject({
  format: z.literal(SKILL_REPORT_FORMAT), revision, applied: revision,
  state: z.enum(["waiting", "listed", "unconfirmed", "needs-restart", "failed"]),
  reason: z.string().optional(), harness: z.string(), checkedAt: z.number().int().nonnegative().max(8.64e15),
  skills: z.array(z.strictObject({ name: z.string(), from: z.enum(["managed", "other", "unknown"]), path: z.string().optional() })),
});
const agentSchema = z.strictObject({ name: z.string().min(1), space: z.string().min(1) });

/** The record's bytes. A writer replaces these files as a whole, and the reader refuses a file that was replaced under
 *  it, so it opens the new one. */
function readRecord(path: string): Buffer | undefined {
  for (let left = 5; ; left--)
    try { return readLocalRecordSource(path, 1024 * 1024, true); }
    catch (error) { if (left === 0 || !(error instanceof CommandFailure && error.code === "CONFLICT")) throw error; }
}

function readJson<T>(path: string, schema: z.ZodType<T>): T | undefined {
  try {
    const bytes = readRecord(path);
    return bytes === undefined ? undefined : schema.parse(JSON.parse(bytes.toString("utf8")));
  } catch (error) {
    throw new Error(`cannot read ${path}: ${rejectionText(error)}`, { cause: error });
  }
}

function readStoredSelection(dir: string, agent?: string): StoredSelection | undefined {
  const stored = readJson(selectionPath(dir), storedSchema);
  if (!stored) {
    if ([agentPath(dir), viewPath(dir)].some((path) => lstatSync(path, { throwIfNoEntry: false })))
      throw new Error(`${selectionPath(dir)} is missing`);
    return undefined;
  }
  if (agent !== undefined && stored.selection.agent !== agent)
    throw new Error(`${selectionPath(dir)} belongs to ${stored.selection.agent}, not ${agent}`);
  if (new Set(stored.selection.skills.map(({ package: name }) => name)).size !== stored.selection.skills.length ||
      stored.selection.skills.some(({ only }) => only !== undefined && (!only.length || new Set(only).size !== only.length)) ||
      Object.values(stored.touched).some((last) => last > stored.selection.revision))
    throw new Error(`${selectionPath(dir)} has inconsistent selections or revisions`);
  return stored;
}

export function readSeatSelection(dir: string): AgentSelection | undefined {
  return readStoredSelection(dir)?.selection;
}

export function readSeatSkillReport(dir: string): SkillReport | undefined {
  return readJson(reportPath(dir), reportSchema);
}

/** Find this computer's matching launches under a recorded workspace. */
export function localSkillAgents(workspaceRoot: string, name: string, space?: string): { dir: string; lifecycleUid: string; space: string }[] {
  const stores = realDirNoSymlink(workspaceRoot, ".cotal", "seat-stores");
  if (!stores) return [];
  const damaged: unknown[] = [];
  const found = readdirSync(stores, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory()) return [];
    try { assertLifecycleToken(entry.name); } catch { return []; }
    try {
      const dir = realDirNoSymlink(stores, entry.name, "skills");
      const agent = dir && readJson(agentPath(dir), agentSchema);
      return dir && agent && agent.name === name && (space === undefined || agent.space === space)
        ? [{ dir, lifecycleUid: entry.name, space: agent.space }] : [];
    } catch (error) { damaged.push(error); return []; }
  });
  // Another agent's damaged record does not hide this one. When none matches, it may be the one meant.
  if (!found.length && damaged.length) throw damaged[0];
  return found;
}

/** One lookup reads and checks each package once, however many skills of it are chosen. */
function lookupOnce(readPackage: PackageLookup = storedPackage): PackageLookup {
  const read = new Map<string, SkillPackage | undefined>();
  return (pin) => {
    const key = storedPackageDir(pin);
    if (!read.has(key)) read.set(key, readPackage(pin));
    return read.get(key);
  };
}

function viewOf(selection: AgentSelection, lookup: PackageLookup, pathOf = storedPackageDir): SkillView {
  return {
    format: SKILL_VIEW_FORMAT, revision: selection.revision, store: skillStoreDir(),
    skills: selectedSkills(selection, lookup).map(({ skill, pin }) => ({
      ...pin, name: skill.name, description: skill.description, path: join(pathOf(pin), ...skill.path.split("/")),
    })),
  };
}

const readStoredText = (pin: PackagePin, path: string) => readFileSync(join(storedPackageDir(pin), ...path.split("/")), "utf8");

function guidanceOf(selection: AgentSelection, lookup: PackageLookup, readText = readStoredText): string | undefined {
  const text = standingGuidance(selection, lookup, readText);
  const templates = selection.operatingModel && lookup(selection.operatingModel)?.operatingModel?.templates;
  if (!templates?.length) return text;
  return `${text === undefined ? "" : `${text}\n\n`}Templates for this way of working: ${templates.map((path) => join(storedPackageDir(selection.operatingModel!), ...path.split("/"))).join(", ")}`;
}

const guided = ({ operatingModel, limits }: AgentSelection): boolean => operatingModel !== null || limits.length > 0;

type Pin = typeof pinPackage;

/** Turn package references into one entry per package. */
export function pinSkillReferences(references: readonly string[], pinReference: Pin = pinPackage): SelectedSkills[] {
  const entries = new Map<string, SelectedSkills>();
  for (const reference of references) {
    const parsed = parsePackageReference(reference);
    const { pin } = pinReference(parsed);
    const before = entries.get(pin.package);
    if (before && before.checksum !== pin.checksum) throw new Error(`the list names two versions of ${pin.package}, ${before.version} and ${pin.version}`);
    if (parsed.skill === undefined) entries.set(pin.package, { ...pin });
    else if (!before || before.only) entries.set(pin.package, { ...pin, only: [...new Set([...(before?.only ?? []), parsed.skill])] });
  }
  return [...entries.values()];
}

/** The change that chooses an Operating Model, with the library skills it uses. A package the agent
 *  already has stays at its version, so a version the Operating Model does not take is refused. */
export function operatingModelChange(choice: NonNullable<SkillChoice["operatingModel"]>, current: AgentSelection, pinReference: Pin = pinPackage): SelectionChange {
  const reference = parsePackageReference(choice.use);
  if (reference.skill !== undefined) throw new Error(`choose an Operating Model by package, without /${reference.skill}`);
  const { pin, package: found } = pinReference(reference);
  const add = (found.operatingModel?.uses ?? []).flatMap((use): SelectedSkills[] => {
    const chosen = current.skills.find((entry) => entry.package === use.package);
    if (chosen && !versionInRange(chosen.version, use.version))
      throw new Error(`${pin.package}@${pin.version} needs ${use.package} ${use.version}, and the agent has ${chosen.version}; choose that package in a version it takes`);
    if (chosen && !chosen.only) return [];
    const { package: name, version, checksum } = chosen ?? pinReference({ package: use.package, version: use.version, neededBy: `${pin.package}@${pin.version}` }).pin;
    return [{ package: name, version, checksum, ...(use.skills ? { only: [...new Set([...(chosen?.only ?? []), ...use.skills])] } : {}) }];
  });
  return {
    operatingModel: { ...pin, role: choice.role }, ...(add.length ? { add } : {}),
    ...(choice.values ? { values: choice.values } : {}), ...(choice.choices ? { choices: choice.choices } : {}),
  };
}

function firstSelection(agent: string, choice: SkillChoice, pinReference: Pin, lookup: PackageLookup): StoredSelection {
  let stored = emptySelection(agent);
  const apply = (change: SelectionChange) => {
    const result = changeSelection(stored, stored.selection.revision, change, lookup);
    if (!result.ok) throw new Error(`the skills chosen for ${agent} cannot be used: ${result.refusal.message}`);
    stored = result.stored;
  };
  if (choice.skills?.length) apply({ add: pinSkillReferences(choice.skills, pinReference) });
  if (choice.operatingModel) apply(operatingModelChange(choice.operatingModel, stored.selection, pinReference));
  return stored;
}

/** Publish a list: the list, the standing guidance, and last the view, which is what the connector
 *  watches. */
function writeSelection(dir: string, stored: StoredSelection): SkillView {
  const { view, guidance } = selectionFiles(stored);
  publishSelection(dir, stored, view, guidance);
  return view;
}

function selectionFiles(stored: StoredSelection, lookup = lookupOnce(), readText = readStoredText): { view: SkillView; guidance: string | undefined } {
  return { view: viewOf(stored.selection, lookup), guidance: guidanceOf(stored.selection, lookup, readText) };
}

function publishSelection(dir: string, stored: StoredSelection, view: SkillView, guidance: string | undefined): void {
  writeSecretFileAtomic(selectionPath(dir), `${JSON.stringify(stored, null, 2)}\n`);
  if (guidance === undefined) rmSync(guidancePath(dir), { force: true });
  else writeSecretFileAtomic(guidancePath(dir), `${guidance}\n`);
  writeSecretFileAtomic(viewPath(dir), `${JSON.stringify(view, null, 2)}\n`);
}

function locked<T>(dir: string, run: () => T): T {
  const lock = acquireLock(join(dir, "selection.lock"), { waitMs: 10_000, label: "this agent's skill list" });
  try { return run(); } finally { lock.release(); }
}

/** The skills one launch starts with. An agent that already has a list keeps it, whatever its persona
 *  says now, so a restart never brings back a skill that was switched off. */
type SeatSkillOptions = { workspaceRoot: string; lifecycleUid: string; agent: string; space: string; choice: SkillChoice };

export function prepareSeatSkills(opts: SeatSkillOptions): LaunchSkills {
  try {
    seatSkillsDir(opts.workspaceRoot, opts.lifecycleUid); // Validate the lifecycle before using it as a path segment.
    const dir = ensureDirNoSymlink(opts.workspaceRoot, ".cotal", "seat-stores", opts.lifecycleUid, "skills");
    return locked(dir, () => {
      const agent = readJson(agentPath(dir), agentSchema);
      if (agent && (agent.name !== opts.agent || agent.space !== opts.space))
        throw new Error(`${agentPath(dir)} belongs to ${agent.name} in ${agent.space}`);
      const stored = readStoredSelection(dir, opts.agent) ?? firstSelection(opts.agent, opts.choice, pinPackage, lookupOnce());
      const view = writeSelection(dir, stored);
      if (!agent) writeSecretFileAtomic(agentPath(dir), `${JSON.stringify({ name: opts.agent, space: opts.space })}\n`);
      return { dir, view, guided: guided(stored.selection) };
    });
  } catch (error) {
    throw new Error(`the skill list for ${opts.agent} cannot be used: ${rejectionText(error)}`, { cause: error });
  }
}

/** Check what a new or retained agent would start with, without writing any files. */
export function previewSeatSkills(agent: string, choice: SkillChoice, seat?: Pick<SeatSkillOptions, "workspaceRoot" | "lifecycleUid">): LaunchSkills {
  try {
    if (seat) {
      const dir = seatSkillsDir(seat.workspaceRoot, seat.lifecycleUid);
      const existing = realDirNoSymlink(seat.workspaceRoot, ".cotal", "seat-stores", seat.lifecycleUid, "skills");
      const stored = existing && readStoredSelection(dir, agent);
      if (stored) {
        const lookup = lookupOnce();
        guidanceOf(stored.selection, lookup);
        return { view: viewOf(stored.selection, lookup), guided: guided(stored.selection) };
      }
    }
    const local = new Map<string, ReturnType<typeof resolvePackage>>();
    const stored = firstSelection(agent, choice, (reference) => {
      const found = resolvePackage(reference);
      const { name, version, checksum } = found.package;
      local.set(checksum, found);
      return { pin: { package: name, version, checksum }, package: found.package };
    }, (pin) => local.get(pin.checksum)?.package);
    return { view: viewOf(stored.selection, (pin) => local.get(pin.checksum)?.package, (pin) => local.get(pin.checksum)!.root), guided: guided(stored.selection) };
  } catch (error) {
    throw new Error(`the skill list for ${agent} cannot be used: ${rejectionText(error)}`, { cause: error });
  }
}

/** Change a running or sleeping agent's list. The connector sees the new view at its next safe step. */
export function changeSeatSkills(dir: string, from: number | undefined, change: SelectionChange | ((current: AgentSelection) => SelectionChange)): SelectionResult {
  return locked(dir, () => {
    const current = readStoredSelection(dir);
    if (!current) throw new Error("this agent has no skill list; it was started by a Cotal version without one");
    const wanted = typeof change === "function" ? change(current.selection) : change;
    const result = changeSelection(current, from ?? current.selection.revision, wanted, lookupOnce());
    if (result.ok) writeSelection(dir, result.stored);
    return result;
  });
}

/** Resolve only the store of an already identified lifecycle. */
export function ownedSeatSkillsDir(root: string, uid: string, space: string, name: string): string | undefined {
  assertLifecycleToken(uid);
  const dir = realDirNoSymlink(root, ".cotal", "seat-stores", uid, "skills");
  if (!dir) return undefined;
  const agent = readJson(agentPath(dir), agentSchema);
  return agent?.name === name && agent.space === space ? dir : undefined;
}

export function readRemoteSelection(dir: string): { stored: StoredSelection; skills: Map<string, PackagePin> } {
  const stored = readStoredSelection(dir);
  if (!stored || Buffer.byteLength(JSON.stringify(stored.selection)) > MAX_SELECTION_BYTES)
    throw new Error("This agent has no readable skill list.");
  const skills = new Map(selectedSkills(stored.selection, lookupOnce()).map(({ skill, pin }) => [skill.name, pin]));
  return { stored, skills };
}

function selectionPins(selection: Pick<AgentSelection, "skills" | "operatingModel">): PackagePin[] {
  return [...selection.skills, ...(selection.operatingModel ? [selection.operatingModel] : [])];
}

export async function changeSeatSkillsGuarded(dir: string, from: number, change: SelectionChange, guards: {
  beforeRead(): Promise<() => void>; beforeWrite(): Promise<() => void>; writing(): void;
}): Promise<SelectionResult> {
  const lock = await acquireLockAsync(join(dir, "selection.lock"), { waitMs: 10_000, label: "this agent's skill list" });
  try {
    (await guards.beforeRead())();
    const { stored } = readRemoteSelection(dir);
    const pins = selectionPins({ skills: change.add ?? [], operatingModel: change.operatingModel ?? null });
    const requested = new Set(pins.map(storedPackageDir));
    let copies: ReturnType<typeof prepareShippedCopies> | undefined;
    const needed: NonNullable<typeof copies> = new Map();
    const lookup = lookupOnce((pin) => {
      const local = storedPackage(pin);
      const key = storedPackageDir(pin);
      if (local || !requested.has(key)) return local;
      copies ??= prepareShippedCopies(pins);
      const copy = copies.get(key);
      if (copy) needed.set(key, copy);
      return copy?.package;
    });
    const result = changeSelection(stored, from, change, lookup);
    if (result.ok) {
      const { view, guidance } = selectionFiles(result.stored, lookup, (pin, path) => {
        const copy = needed.get(storedPackageDir(pin));
        return copy ? copy.text(path) : readStoredText(pin, path);
      });
      const selected = new Set(selectionPins(result.stored.selection).map(storedPackageDir));
      (await guards.beforeWrite())();
      guards.writing();
      for (const [key, copy] of needed) if (selected.has(key)) copy.store();
      publishSelection(dir, result.stored, view, guidance);
    }
    return result;
  } finally { lock.release(); }
}
