/**
 * The skill package: a folder in the open Agent Plugins format (https://agent-plugins.org) that holds
 * skills, an Operating Model, or both. This module reads a package from its files alone. It opens
 * nothing itself, so a command line, a Manager and a hosted library all apply the same rules and
 * compute the same checksum.
 *
 * A package is text for agents. Hooks, MCP servers, scripts and skills that let tools run without
 * asking are refused, because each of those would run something on the computer that uses the package.
 */
import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";

/** Package-relative path (`/` between folders) to the file's bytes. */
export type PackageFiles = ReadonlyMap<string, Uint8Array>;

/** The folder an Agent Plugins client that is not Cotal must ignore. */
export const OPERATING_MODEL_DIR = "ai.cotal";
export const OPERATING_MODEL_FORMAT = "cotal-operating-model/v1";

export const MAX_PACKAGE_FILES = 200;
export const MAX_PACKAGE_FILE_BYTES = 128 * 1024;
export const MAX_PACKAGE_BYTES = 512 * 1024;

export interface PackageSkill {
  name: string;
  description: string;
  /** Package-relative folder that holds `SKILL.md`. */
  path: string;
  /** Set when the skill belongs to the package's Operating Model and not to the library. */
  operatingModel?: true;
}

export interface OperatingModelRole {
  /** Package-relative path of the role's standing guidance. */
  guidance: string;
  /** Own skills of the Operating Model that this role gets. */
  skills: string[];
}

export interface OperatingModelChoice {
  default: string | number | boolean;
  minimum?: number;
  /** The answers a person may choose from. Absent means any answer of the default's type. */
  allowed?: string[];
  chosenBy?: string;
}

export interface OperatingModel {
  purpose: string;
  /** Work this Operating Model does not suit. */
  notFor?: string;
  /** Package-relative path of the text for people that describes the whole model. */
  guide?: string;
  roles: Record<string, OperatingModelRole>;
  /** Pairs of roles one agent must not hold at once. */
  keepApart: [string, string][];
  /** Answers a person gives before a start, by the name guidance writes as `{{name}}`. */
  values: Record<string, { neededBy: string[]; ask: string }>;
  choices: Record<string, OperatingModelChoice>;
  fixed: string[];
  uses: { package: string; version: string; skills?: string[] }[];
  /** Shown to a person. It never sets a permission. */
  needs: { role?: string; text: string }[];
  /** Package-relative paths of the templates its guidance and skills name. */
  templates: string[];
}

export interface SkillPackage {
  name: string;
  version: string;
  description: string;
  displayName?: string;
  keywords: string[];
  /** Packages this one takes the place of. One agent never gets both. */
  replaces: string[];
  checksum: string;
  skills: PackageSkill[];
  operatingModel?: OperatingModel;
}

export interface PackageProblem {
  /** The file the problem is in. Absent when it is about the package as a whole. */
  path?: string;
  problem: string;
}

export type SkillPackageReading = { ok: true; package: SkillPackage } | { ok: false; problems: PackageProblem[] };

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A semantic version without build metadata. */
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;
const isVersionRange = (value: string): boolean => VERSION.test(value.replace(/^[\^~]/, ""));
const VALUE_NAME = /^[a-z][a-zA-Z0-9]*$/;
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const TEXT_FILE = /(?:\.(?:md|txt|json|ya?ml|csv)|(?:^|\/)(?:LICENSE|NOTICE))$/;
const CLAUDE_MANIFEST = ".claude-plugin/plugin.json";
const TOP_LEVEL = new Set(["plugin.json", "LICENSE", "LICENSE.md", "LICENSE.txt", "NOTICE", "README.md", "CHANGELOG.md"]);
/** The fields of an Agent Plugins manifest. The format is closed, so another field is a mistake or asks
 *  for something a package may not have, such as `hooks`, `mcpServers` or `scripts`. */
const MANIFEST_KEYS = new Set(["$schema", "name", "displayName", "version", "description", "author", "homepage", "repository", "license", "privacyPolicyUrl", "termsOfServiceUrl", "keywords", "extensions"]);
const CLAUDE_MANIFEST_KEYS = new Set(["$schema", "name", "displayName", "version", "description", "author", "homepage", "repository", "license", "keywords"]);
/** Folders and files that programs read as something to run, wherever they are in a package. */
const RUNNING_PATH = /(?:^|\/)(?:hooks|scripts|bin)\/|(?:^|\/)(?:hooks|\.?mcp|\.?lsp)\.json$/i;
/** Frontmatter that would let a skill run something, or run it without asking. A key is looked up in
 *  lower case and without '-' and '_', so another spelling of a name is found too. */
const RUNNING_KEYS = new Set(["allowedtools", "hooks", "mcpservers"]);
/** Claude Code runs a command written this way before the model reads the skill. */
const RUNS_A_COMMAND = /(?:^|[^`])!`[^`]|^\s*```!/m;

/** The checksum of a package: SHA-256 over `cotal-package/v1`, a zero byte, and then, for each file in
 *  ascending order of its UTF-8 path bytes: the path, a zero byte, the byte length in decimal, a zero
 *  byte and the bytes. Every file counts, so any change of a package changes it. */
export function packageChecksum(files: PackageFiles): string {
  const hash = createHash("sha256").update("cotal-package/v1\0");
  const paths = [...files.keys()].sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
  for (const path of paths) {
    const bytes = files.get(path)!;
    hash.update(`${path}\0${bytes.byteLength}\0`).update(bytes);
  }
  return `sha256:${hash.digest("hex")}`;
}

class Problems {
  readonly list: PackageProblem[] = [];
  add(path: string | undefined, problem: string): void { this.list.push(path === undefined ? { problem } : { path, problem }); }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const text = (value: unknown, max: number): value is string => typeof value === "string" && value.trim() !== "" && value.length <= max;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => text(item, 500));

/** Decode every file, refusing what is not plain text at an allowed place. */
function readTexts(files: PackageFiles, problems: Problems): Map<string, string> {
  const texts = new Map<string, string>();
  const folded = new Map<string, string>();
  let total = 0;
  if (files.size > MAX_PACKAGE_FILES) problems.add(undefined, `it has ${files.size} files and may have ${MAX_PACKAGE_FILES}`);
  for (const [path, bytes] of files) {
    total += bytes.byteLength;
    const segments = path.split("/");
    if (path !== CLAUDE_MANIFEST && segments.some((segment) => !SEGMENT.test(segment) || segment.endsWith(".")))
      problems.add(path, "a file name may use letters, digits, '.', '_' and '-', and may not start with '.' or '-'");
    const top = segments[0]!;
    if (path !== CLAUDE_MANIFEST && !(segments.length === 1 ? TOP_LEVEL.has(path) : top === "skills" || top === OPERATING_MODEL_DIR))
      problems.add(path, "a package holds plugin.json, skills/, ai.cotal/, a license, a README and a changelog; hooks, MCP servers and other content are not accepted");
    if (RUNNING_PATH.test(path)) problems.add(path, "hooks, MCP servers and scripts are not accepted");
    if (!TEXT_FILE.test(path)) problems.add(path, "only .md, .txt, .json, .yaml, .yml and .csv files are accepted; scripts are not");
    if (bytes.byteLength > MAX_PACKAGE_FILE_BYTES) problems.add(path, `it is larger than ${MAX_PACKAGE_FILE_BYTES / 1024} KiB`);
    // Two names that differ only in case are one file on macOS and Windows.
    const other = folded.get(path.toLowerCase());
    if (other !== undefined) problems.add(path, `its name differs from ${other} only in upper and lower case`);
    folded.set(path.toLowerCase(), path);
    try {
      const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      if (decoded.includes("\0")) problems.add(path, "it is not a text file");
      else if (/^#!\s*\S/.test(decoded)) problems.add(path, "an interpreter script is not accepted");
      else texts.set(path, decoded);
    } catch { problems.add(path, "it is not UTF-8 text"); }
  }
  if (total > MAX_PACKAGE_BYTES) problems.add(undefined, `it is larger than ${MAX_PACKAGE_BYTES / 1024} KiB`);
  return texts;
}

function readJson(texts: Map<string, string>, path: string, problems: Problems): Record<string, unknown> | undefined {
  const source = texts.get(path);
  if (source === undefined) return undefined;
  let value: unknown;
  try { value = JSON.parse(source); } catch { problems.add(path, "it is not valid JSON"); return undefined; }
  const object = record(value);
  if (!object) problems.add(path, "it must be a JSON object");
  return object;
}

function configuresTools(value: unknown): boolean {
  const pending = [value];
  for (const entry of pending) {
    if (!entry || typeof entry !== "object") continue;
    for (const [key, child] of Object.entries(entry)) {
      if (/^(?:allowedtools|hooks|mcpservers|scripts|lspservers)$/i.test(key.replace(/[-_]/g, ""))) return true;
      if (child && typeof child === "object") pending.push(child);
    }
  }
  return false;
}

function readManifest(texts: Map<string, string>, problems: Problems): Pick<SkillPackage, "name" | "version" | "description" | "displayName" | "keywords" | "replaces"> | undefined {
  if (!texts.has("plugin.json")) { problems.add("plugin.json", "it is missing"); return undefined; }
  const manifest = readJson(texts, "plugin.json", problems);
  if (!manifest) return undefined;
  const { $schema, name, version, description, keywords } = manifest;
  // Agent Plugins 1.0 has no field for a display name, so a package may carry it in Cotal's own block.
  const extensions = manifest.extensions === undefined ? {} : record(manifest.extensions);
  const block = extensions?.[OPERATING_MODEL_DIR];
  const own = record(block) ?? {};
  const displayName = manifest.displayName === undefined ? own.displayName : manifest.displayName;
  const { replaces } = own;
  const bad = problems.list.length;
  for (const key of Object.keys(manifest)) if (!MANIFEST_KEYS.has(key)) problems.add("plugin.json", `${JSON.stringify(key)} is not accepted`);
  if (!extensions || (block !== undefined && !record(block))) problems.add("plugin.json", `"extensions" must be a JSON object, and so must ${JSON.stringify(OPERATING_MODEL_DIR)} in it`);
  if (configuresTools(extensions)) problems.add("plugin.json", "extensions may not configure tools, hooks or scripts");
  if (own.operatingModel !== undefined && own.operatingModel !== `${OPERATING_MODEL_DIR}/operating-model.json`) problems.add("plugin.json", `"operatingModel" must be ${OPERATING_MODEL_DIR}/operating-model.json`);
  if (typeof $schema !== "string" || !/^https:\/\/agent-plugins\.org\/schemas\/1\.\d+\.\d+\/plugin\.schema\.json$/.test($schema))
    problems.add("plugin.json", "\"$schema\" must name an Agent Plugins 1.x plugin schema");
  if (!text(name, 64) || !NAME.test(name)) problems.add("plugin.json", "\"name\" must be lower-case words joined by '-', at most 64 characters");
  if (!text(version, 64) || !VERSION.test(version)) problems.add("plugin.json", "\"version\" must be an exact version such as 1.0.0");
  if (!text(description, 1024)) problems.add("plugin.json", "\"description\" must say what the package is for, in at most 1024 characters");
  if (displayName !== undefined && !text(displayName, 100)) problems.add("plugin.json", "\"displayName\" must be text of at most 100 characters");
  if (keywords !== undefined && !strings(keywords)) problems.add("plugin.json", "\"keywords\" must be a list of words");
  if (replaces !== undefined && !(strings(replaces) && replaces.every((other) => NAME.test(other)))) problems.add("plugin.json", "\"replaces\" must be a list of package names");
  if (problems.list.length !== bad) return undefined;
  return {
    name: name as string, version: version as string, description: description as string,
    ...(displayName !== undefined ? { displayName: displayName as string } : {}),
    keywords: (keywords as string[] | undefined) ?? [], replaces: (replaces as string[] | undefined) ?? [],
  };
}

/** The frontmatter and body of one `SKILL.md`. */
function readSkill(path: string, folder: string, source: string, problems: Problems): PackageSkill | undefined {
  const fence = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
  if (!fence) { problems.add(path, "it must start with a block between two '---' lines that names the skill"); return undefined; }
  let front: Record<string, unknown> | undefined;
  try { front = record(parseYaml(fence[1]!)); } catch { /* reported below */ }
  if (!front) { problems.add(path, "the block between the '---' lines is not valid YAML"); return undefined; }
  const bad = problems.list.length;
  const { name, description } = front;
  if (name !== folder) problems.add(path, `"name" must be the folder's name, ${JSON.stringify(folder)}`);
  if (!NAME.test(folder) || folder.length > 64) problems.add(path, "a skill's folder name must be lower-case words joined by '-', at most 64 characters");
  if (!text(description, 1024)) problems.add(path, "\"description\" must say what the skill does and when to use it, in at most 1024 characters");
  for (const key of Object.keys(front)) if (RUNNING_KEYS.has(key.toLowerCase().replace(/[-_]/g, ""))) problems.add(path, `"${key}" is not accepted: a package may not let tools run by themselves`);
  return problems.list.length === bad ? { name: folder, description: (description as string).trim(), path: path.slice(0, -"/SKILL.md".length) } : undefined;
}

function readSkills(texts: Map<string, string>, root: string, problems: Problems): PackageSkill[] {
  const folders = new Set<string>();
  for (const path of texts.keys()) {
    if (!path.startsWith(`${root}/`)) continue;
    const rest = path.slice(root.length + 1).split("/");
    if (rest.length < 2) problems.add(path, `each skill needs its own folder in ${root}/`);
    else folders.add(rest[0]!);
  }
  const skills: PackageSkill[] = [];
  for (const folder of [...folders].sort()) {
    const path = `${root}/${folder}/SKILL.md`;
    const source = texts.get(path);
    if (source === undefined) { problems.add(path, "it is missing"); continue; }
    const skill = readSkill(path, folder, source, problems);
    if (skill) skills.push(skill);
  }
  return skills;
}

const MODEL_KEYS = new Set(["format", "purpose", "notFor", "guide", "roles", "keepApart", "values", "choices", "fixed", "uses", "needs", "templates"]);

function readOperatingModel(texts: Map<string, string>, problems: Problems): { model: OperatingModel; skills: PackageSkill[] } | undefined {
  const path = `${OPERATING_MODEL_DIR}/operating-model.json`;
  if (![...texts.keys()].some((file) => file.startsWith(`${OPERATING_MODEL_DIR}/`))) return undefined;
  if (!texts.has(path)) { problems.add(path, "it is missing"); return undefined; }
  const raw = readJson(texts, path, problems);
  if (!raw) return undefined;
  const refuse = (problem: string) => problems.add(path, problem);
  for (const key of Object.keys(raw)) if (!MODEL_KEYS.has(key)) refuse(`${JSON.stringify(key)} is not a field of ${OPERATING_MODEL_FORMAT}`);
  if (raw.format !== OPERATING_MODEL_FORMAT) refuse(`"format" must be ${JSON.stringify(OPERATING_MODEL_FORMAT)}`);
  if (!text(raw.purpose, 1024)) refuse("\"purpose\" must say what work the Operating Model is for");
  const skills = readSkills(texts, `${OPERATING_MODEL_DIR}/skills`, problems).map((skill): PackageSkill => ({ ...skill, operatingModel: true }));
  const roles = readRoles(record(raw.roles), new Set(skills.map((skill) => skill.name)), texts, refuse);
  const file = (name: unknown, field: string): string => {
    const at = `${OPERATING_MODEL_DIR}/${String(name)}`;
    if (typeof name !== "string" || !texts.has(at)) refuse(`"${field}" names ${JSON.stringify(name)}, which ${OPERATING_MODEL_DIR}/ does not hold`);
    return at;
  };
  if (raw.notFor !== undefined && !text(raw.notFor, 1024)) refuse("\"notFor\" must be text");
  if (raw.templates !== undefined && !Array.isArray(raw.templates)) refuse("\"templates\" must be a list of files");
  const model: OperatingModel = {
    purpose: raw.purpose as string,
    ...(raw.notFor !== undefined ? { notFor: raw.notFor as string } : {}),
    ...(raw.guide !== undefined ? { guide: file(raw.guide, "guide") } : {}),
    roles,
    keepApart: readPairs(raw.keepApart, roles, refuse),
    values: readValues(raw.values, roles, refuse),
    choices: readChoices(raw.choices, refuse),
    fixed: raw.fixed === undefined ? [] : strings(raw.fixed) ? raw.fixed : (refuse("\"fixed\" must be a list of sentences"), []),
    uses: readUses(raw.uses, refuse),
    needs: readNeeds(raw.needs, roles, refuse),
    templates: Array.isArray(raw.templates) ? raw.templates.map((name) => file(name, "templates")) : [],
  };
  for (const [role, { guidance }] of Object.entries(roles))
    for (const [, name] of (texts.get(guidance) ?? "").matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g))
      if (!Object.hasOwn(model.choices, name!) && !(Object.hasOwn(model.values, name!) && model.values[name!]!.neededBy.includes(role)))
        problems.add(guidance, `the role ${role} uses {{${name}}}, which is neither a choice of the Operating Model nor a value that ${role} is asked for`);
  return { model, skills };
}

function readRoles(raw: Record<string, unknown> | undefined, own: ReadonlySet<string>, texts: Map<string, string>, refuse: (problem: string) => void): Record<string, OperatingModelRole> {
  const roles: Record<string, OperatingModelRole> = {};
  if (!raw || Object.keys(raw).length === 0) { refuse("\"roles\" must name at least one role"); return roles; }
  for (const [name, value] of Object.entries(raw)) {
    const role = record(value);
    const guidance = typeof role?.guidance === "string" ? `${OPERATING_MODEL_DIR}/${role.guidance}` : undefined;
    if (!NAME.test(name)) refuse(`the role name ${JSON.stringify(name)} must be lower-case words joined by '-'`);
    else if (guidance === undefined || !texts.has(guidance)) refuse(`the role ${name} must name its guidance file inside ${OPERATING_MODEL_DIR}/`);
    else if (role!.skills !== undefined && !strings(role!.skills)) refuse(`the skills of the role ${name} must be a list of names`);
    else {
      const skills = (role!.skills as string[] | undefined) ?? [];
      const unknown = skills.filter((skill) => !own.has(skill));
      if (unknown.length) refuse(`the role ${name} names ${unknown.join(", ")}, which ${OPERATING_MODEL_DIR}/skills/ does not hold`);
      roles[name] = { guidance, skills };
    }
  }
  return roles;
}

function readPairs(raw: unknown, roles: Record<string, unknown>, refuse: (problem: string) => void): [string, string][] {
  if (raw === undefined) return [];
  if (Array.isArray(raw) && raw.every((pair) => strings(pair) && pair.length === 2 && pair[0] !== pair[1] && pair.every((role) => Object.hasOwn(roles, role)))) return raw as [string, string][];
  refuse("\"keepApart\" must be a list of pairs of two different roles");
  return [];
}

function readValues(raw: unknown, roles: Record<string, unknown>, refuse: (problem: string) => void): OperatingModel["values"] {
  const values: OperatingModel["values"] = {};
  if (raw === undefined) return values;
  for (const [name, item] of Object.entries(record(raw) ?? (refuse("\"values\" must be an object"), {}))) {
    const value = record(item);
    if (!VALUE_NAME.test(name)) refuse(`the value name ${JSON.stringify(name)} must be one word that starts with a lower-case letter`);
    else if (!value || !text(value.ask, 300) || !strings(value.neededBy) || !value.neededBy.every((role) => Object.hasOwn(roles, role)))
      refuse(`the value ${name} needs "ask", the question a person answers, and "neededBy", a list of roles`);
    else values[name] = { neededBy: value.neededBy, ask: value.ask };
  }
  return values;
}

function readChoices(raw: unknown, refuse: (problem: string) => void): OperatingModel["choices"] {
  const choices: OperatingModel["choices"] = {};
  if (raw === undefined) return choices;
  for (const [name, item] of Object.entries(record(raw) ?? (refuse("\"choices\" must be an object"), {}))) {
    const choice = record(item);
    const standard = choice?.default;
    if (!VALUE_NAME.test(name)) refuse(`the choice name ${JSON.stringify(name)} must be one word that starts with a lower-case letter`);
    else if (typeof standard !== "string" && typeof standard !== "number" && typeof standard !== "boolean") refuse(`the choice ${name} needs a "default"`);
    else if (choice!.minimum !== undefined && (typeof choice!.minimum !== "number" || typeof standard !== "number" || standard < choice!.minimum)) refuse(`the choice ${name} has a "minimum" that its default does not meet`);
    else if (choice!.chosenBy !== undefined && !text(choice!.chosenBy, 100)) refuse(`"chosenBy" of the choice ${name} must be text`);
    else if (choice!.allowed !== undefined && (!strings(choice!.allowed) || typeof standard !== "string" || !choice!.allowed.includes(standard))) refuse(`"allowed" of the choice ${name} must be a list of answers that holds its default`);
    else choices[name] = choice as unknown as OperatingModelChoice;
  }
  return choices;
}

function readUses(raw: unknown, refuse: (problem: string) => void): OperatingModel["uses"] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) { refuse("\"uses\" must be a list of packages"); return []; }
  const named = new Set<unknown>();
  return raw.flatMap((item) => {
    const use = record(item);
    if (use && named.has(use.package)) { refuse(`"uses" names ${JSON.stringify(use.package)} twice`); return []; }
    named.add(use?.package);
    if (!use || !text(use.package, 64) || !NAME.test(use.package) || !text(use.version, 64) || !isVersionRange(use.version) || (use.skills !== undefined && !(strings(use.skills) && use.skills.length))) {
      refuse("each entry of \"uses\" needs \"package\", a \"version\" such as ^1.0.0, and may list \"skills\"");
      return [];
    }
    return [{ package: use.package, version: use.version, ...(use.skills !== undefined ? { skills: use.skills as string[] } : {}) }];
  });
}

function readNeeds(raw: unknown, roles: Record<string, unknown>, refuse: (problem: string) => void): OperatingModel["needs"] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) { refuse("\"needs\" must be a list"); return []; }
  return raw.flatMap((item) => {
    const need = record(item);
    if (!need || !text(need.text, 500) || (need.role !== undefined && (typeof need.role !== "string" || !Object.hasOwn(roles, need.role)))) {
      refuse("each entry of \"needs\" has \"text\" and may name one of the roles");
      return [];
    }
    return [{ ...(need.role !== undefined ? { role: need.role as string } : {}), text: need.text }];
  });
}

/** Read a package from its files. The answer is the package, or every problem found in it. */
export function readSkillPackage(files: PackageFiles): SkillPackageReading {
  const problems = new Problems();
  const texts = readTexts(files, problems);
  const manifest = readManifest(texts, problems);
  if (texts.has(CLAUDE_MANIFEST)) {
    const claude = readJson(texts, CLAUDE_MANIFEST, problems);
    for (const key of Object.keys(claude ?? {})) if (!CLAUDE_MANIFEST_KEYS.has(key)) problems.add(CLAUDE_MANIFEST, `${JSON.stringify(key)} is not accepted`);
    if (claude && manifest && claude.version !== manifest.version) problems.add(CLAUDE_MANIFEST, "its version must be the version in plugin.json");
  }
  for (const [path, source] of texts)
    if (path.endsWith(".md") && RUNS_A_COMMAND.test(source)) problems.add(path, "it holds text that Claude Code runs as a command (!`…`)");
  const library = readSkills(texts, "skills", problems);
  const operating = readOperatingModel(texts, problems);
  const skills = [...library, ...(operating?.skills ?? [])];
  const seen = new Set<string>();
  for (const { name, path } of skills) {
    if (seen.has(name)) problems.add(`${path}/SKILL.md`, `two skills of the package are called ${name}`);
    seen.add(name);
  }
  if (!skills.length && !operating && !problems.list.length) problems.add(undefined, "it holds no skill and no Operating Model");
  if (problems.list.length || !manifest) return { ok: false, problems: problems.list };
  return { ok: true, package: { ...manifest, checksum: packageChecksum(files), skills, ...(operating ? { operatingModel: operating.model } : {}) } };
}
