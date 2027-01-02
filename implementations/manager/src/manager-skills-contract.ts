export const MAX_SKILL_REQUEST_BYTES = 192 * 1024;
export const SKILLS_REFUSED_KIND = "ai.cotal.manager.skills-refused";
export const SKILL_PACKAGE_REFUSED_KIND = "ai.cotal.manager.skill-package-refused";

const text = { type: "string" } as const;
const name = { ...text, pattern: "^[a-z0-9-]+$" } as const;
const checksum = { ...text, pattern: "^sha256:[a-f0-9]{64}$" } as const;
const revision = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const cursor = { ...text, pattern: "^[A-Za-z0-9_-]{43,512}$" } as const;
const array = (items: unknown, maxItems?: number) => ({ type: "array", items, ...(maxItems === undefined ? {} : { maxItems }) });
const closed = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object", additionalProperties: false, ...(required.length ? { required } : {}), properties,
});

const pin = { package: name, version: text, checksum };
const selectionSkills = array(closed({ ...pin, only: array(name) }, ["package", "version", "checksum"]));
const selectionParts = {
  operatingModel: { anyOf: [{ type: "null" }, closed({ ...pin, role: name }, ["package", "version", "checksum", "role"])] },
  values: { type: "object", additionalProperties: text },
  choices: { type: "object", additionalProperties: { anyOf: [text, { type: "number" }, { type: "boolean" }] } },
  limits: array(closed({ text, responsible: text }, ["text"])),
};
const selection = closed({ format: { const: "cotal-selection/v1" }, agent: text, revision, skills: selectionSkills, ...selectionParts },
  ["format", "agent", "revision", "skills", ...Object.keys(selectionParts)]);
const report = closed({
  revision, applied: revision, checkedAt: revision,
  state: { enum: ["waiting", "listed", "unconfirmed", "needs-restart", "failed"] },
  reason: { ...text, maxLength: 300 }, harness: text,
  skills: array(closed({ name, from: { enum: ["managed", "other", "unknown"] }, package: name, version: text }, ["name", "from"])),
}, ["revision", "applied", "state", "harness", "skills", "checkedAt"]);

export const AGENT_SKILLS_INPUT = closed({});
export const AGENT_SKILLS_OUTPUT = closed({ selection, report }, ["selection"]);
export const CHANGE_AGENT_SKILLS_OUTPUT = {
  ...AGENT_SKILLS_OUTPUT,
  description: `Named refusals carry one details entry { kind: "${SKILLS_REFUSED_KIND}", reason }. The reason "revision" also carries the current revision.`,
};
export const CHANGE_AGENT_SKILLS_INPUT = closed({ from: revision, change: closed({
  ...selectionParts, add: selectionSkills, remove: array(closed({ package: name, skill: name }, ["package"])),
}) }, ["from", "change"]);

export const SKILL_PACKAGES_INPUT = closed({ cursor });
export const SKILL_PACKAGES_OUTPUT = closed({
  changes: { enum: ["on", "off"] }, packages: array(closed({ name, version: text, checksum }, ["name", "version", "checksum"])), nextCursor: cursor,
}, ["changes", "packages"]);
export const ADD_SKILL_PACKAGE_INPUT = closed({
  name, version: text, checksum, total: { type: "integer", minimum: 1, maximum: 200 },
  files: array(closed({ path: text, data: text }, ["path", "data"]), 200),
}, ["name", "version", "checksum", "total", "files"]);
export const ADD_SKILL_PACKAGE_OUTPUT = {
  ...closed({ state: { enum: ["partial", "stored"] }, have: {
    type: "integer", minimum: 0, maximum: 200,
    description: "The number of files the Manager holds now. When state is stored, have equals total.",
  } }, ["state", "have"]),
  description: `A refused package carries one details entry { kind: "${SKILL_PACKAGE_REFUSED_KIND}", problems: { path, problem }[] } with at most 20 problems. A refusal with a reason carries { kind: "${SKILLS_REFUSED_KIND}", reason }.`,
};
