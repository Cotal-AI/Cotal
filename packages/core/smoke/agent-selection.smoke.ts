import assert from "node:assert/strict";
import { changeSelection, emptySelection, onlyTakesAway, reportSkills, selectedSkills, standingGuidance, SKILL_VIEW_FORMAT, type SelectionChange, type StoredSelection } from "../src/agent-selection.js";
import { readSkillPackage } from "../src/skill-package.js";
import { fixture, manifest, modelFiles, skillText } from "./skill-fixture.js";

function read(files: ReturnType<typeof fixture>) {
  const result = readSkillPackage(files);
  assert(result.ok);
  const pkg = result.package;
  return { pkg, pin: { package: pkg.name, version: pkg.version, checksum: pkg.checksum } };
}

const example = read(fixture({ ...modelFiles(), "skills/another/SKILL.md": skillText("another") }));
const duplicate = read(fixture({ "plugin.json": JSON.stringify({ ...manifest, name: "duplicate" }) }));
const replacement = read(fixture({ "plugin.json": JSON.stringify({ ...manifest, name: "replacement", extensions: { "ai.cotal": { replaces: ["example"] } } }) }));
const lookup = (pin: typeof example.pin) => [example, duplicate, replacement].find((item) => item.pin.package === pin.package && item.pin.checksum === pin.checksum)?.pkg;
const empty = emptySelection("agent");
function apply(current: StoredSelection, change: SelectionChange, from = current.selection.revision) {
  const result = changeSelection(current, from, change, lookup);
  assert(result.ok, JSON.stringify(result));
  return result.stored;
}
function refuse(reason: string, current: StoredSelection, change: SelectionChange, from = current.selection.revision) {
  const result = changeSelection(current, from, change, lookup);
  assert(!result.ok);
  assert.equal(result.refusal.reason, reason, result.refusal.message);
  return result.refusal.message;
}

const started = apply(empty, { add: [example.pin] });
const revised = apply(started, { limits: [{ text: "Ask first" }] });
const removed = apply(revised, { remove: [{ package: "example", skill: "another" }] }, started.selection.revision);
assert.deepEqual(selectedSkills(removed.selection, lookup).map(({ skill }) => skill.name), ["write-copy"]);
const readded = apply(removed, { add: [example.pin] });
assert.match(refuse("stale", readded, { remove: [{ package: "example", skill: "another" }] }, started.selection.revision), /example\/another was chosen again/);
// Only a pure subtraction may start from an older revision.
const off = { package: "example", skill: "another" };
assert(onlyTakesAway({ remove: [off] }) && onlyTakesAway({ operatingModel: null }) && onlyTakesAway({ remove: [off], operatingModel: null }));
for (const more of [{ add: [duplicate.pin] }, { values: {} }, { choices: {} }, { limits: [] }, { operatingModel: { ...example.pin, role: "writer" } }] satisfies SelectionChange[]) {
  assert(!onlyTakesAway({ remove: [off], ...more }), JSON.stringify(more));
  refuse("stale", revised, { remove: [off], ...more }, started.selection.revision);
}
assert(!onlyTakesAway({}));
refuse("stale", readded, { remove: [{ package: "example" }] }, 100);
refuse("stale", readded, { add: [duplicate.pin] }, 0);
refuse("unknown-package", empty, { add: [{ ...example.pin, checksum: "changed" }] });
refuse("unknown-skill", empty, { add: [{ ...example.pin, only: ["missing"] }] });
refuse("unknown-skill", started, { add: [{ ...example.pin, only: [] }] });
refuse("duplicate-skill", started, { add: [duplicate.pin] });
refuse("replaced-package", started, { add: [replacement.pin] });
refuse("role", empty, { operatingModel: { ...duplicate.pin, role: "writer" } });
refuse("role", empty, { operatingModel: { ...example.pin, role: "unknown" } });
const operatingModel = { ...example.pin, role: "writer" };
refuse("missing-value", empty, { operatingModel });
const wrongChoices: Record<string, string | number>[] = [{ count: 0 }, { count: "two" }, { style: "other" }];
for (const choices of wrongChoices)
  refuse("missing-value", empty, { operatingModel, values: { lead: "Ada" }, choices });
for (const count of [NaN, Infinity]) refuse("missing-value", empty, { operatingModel, values: { lead: "Ada" }, choices: { count } });
refuse("nothing-to-change", empty, { remove: [{ package: "example" }] });
const swapped = apply(apply(empty, { add: [{ ...example.pin, only: ["another"] }] }), { add: [{ ...example.pin, only: ["another", "write-copy"] }], remove: [off] });
assert.deepEqual(swapped.selection.skills, [{ ...example.pin, only: ["write-copy"] }]);
// A change that undoes itself is none, and a skill the package lacks is refused also when the same change removes it.
refuse("nothing-to-change", empty, { add: [example.pin], remove: [{ package: "example" }] });
refuse("unknown-skill", empty, { add: [{ ...example.pin, only: ["write-copy", "missing"] }], remove: [{ package: "example", skill: "missing" }] });
refuse("missing-value", empty, { choices: { count: NaN } });
const withModel = apply(revised, { operatingModel, values: { lead: "Ada" } });
const { checksum, version } = example.pin;
refuse("nothing-to-change", withModel, { operatingModel: { role: "writer", checksum, version, package: "example" } });
assert.deepEqual(selectedSkills(withModel.selection, lookup).map(({ skill }) => skill.name), ["another", "write-copy", "check-copy"]);
assert.equal(standingGuidance(withModel.selection, lookup, () => "Ask {{lead}} for {{count}} reviews."), "Ask Ada for 2 reviews.\n\nLimits set for you:\n- Ask first");
assert.equal(standingGuidance(withModel.selection, lookup, () => " \n"), "Limits set for you:\n- Ask first");
const leftover = apply(withModel, { values: { style: "casual" }, choices: { style: "formal" } });
assert.equal(standingGuidance(leftover.selection, lookup, () => "Write in {{style}} language."), "Write in formal language.\n\nLimits set for you:\n- Ask first");
assert.equal(standingGuidance(apply(withModel, { operatingModel: null }).selection, lookup, () => ""), "Limits set for you:\n- Ask first");

const view = { format: SKILL_VIEW_FORMAT, revision: 1, store: "/store", skills: [{ ...example.pin, name: "write-copy", description: "Write", path: "/store/new" }] } as const;
const listed = reportSkills({ ...view, skills: [...view.skills] }, [{ name: "write-copy", path: "/store/old" }, { name: "write-copy", path: "/personal" }], (path) => path.startsWith("/store/"));
assert.deepEqual(listed.missing, ["write-copy"]);
assert.deepEqual(listed.left, ["write-copy"]);
assert.equal(listed.skills[1]?.from, "other");
// A built-in skill can come without a path. It is a leftover only under a name that was given before.
const none = { ...view, skills: [] };
assert.deepEqual(reportSkills(none, [{ name: "built-in" }], () => false).left, []);
assert.deepEqual(reportSkills(none, [{ name: "write-copy" }], () => false, undefined, new Set(["write-copy"])).left, ["write-copy"]);
assert.deepEqual(reportSkills({ ...view, skills: [...view.skills] }, [{ name: "write-copy" }], () => false).missing, ["write-copy"]);
console.log("agent selection smoke: revisions, guidance, reports and refusals passed");
