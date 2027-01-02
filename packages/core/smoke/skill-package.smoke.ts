import assert from "node:assert/strict";
import { MAX_PACKAGE_FILE_BYTES, MAX_PACKAGE_FILES, packageChecksum, readSkillPackage } from "../src/skill-package.js";
import { fixture, manifest, model, modelFiles, skillText } from "./skill-fixture.js";

const files = fixture();
const small = readSkillPackage(files);
assert(small.ok);
assert.deepEqual(small.package.skills.map(({ name }) => name), ["write-copy"]);
assert.equal(small.package.checksum, "sha256:a0652a6dd0d05b06679cf088998c92b52161ad4348ff3df84365e98ab9c48a3b");
assert.equal(packageChecksum(new Map([...files].reverse())), small.package.checksum);
assert.notEqual(packageChecksum(fixture({ "README.md": "extra" })), small.package.checksum);

function refuses(data: Map<string, Uint8Array>, ...expected: [string | undefined, string][]) {
  const reading = readSkillPackage(data);
  assert(!reading.ok);
  for (const [path, words] of expected)
    assert(reading.problems.some((problem) => problem.path === path && problem.problem.includes(words)), JSON.stringify(reading.problems));
}

refuses(new Map(), ["plugin.json", "missing"]);
refuses(fixture({ "plugin.json": "broken" }), ["plugin.json", "valid JSON"]);
refuses(fixture({ "plugin.json": "[]" }), ["plugin.json", "JSON object"]);
refuses(fixture({ "plugin.json": JSON.stringify({ ...manifest, hooks: {} }) }), ["plugin.json", "hooks"]);
refuses(fixture({ "plugin.json": JSON.stringify({ $schema: "https://example.test/", name: "Bad", version: "latest", description: "", displayName: 1, keywords: [1], extensions: { "ai.cotal": { replaces: ["Bad"] } } }) }),
  ...["$schema", "name", "version", "description", "displayName", "keywords", "replaces"].map((key): [string, string] => ["plugin.json", `"${key}"`]));
refuses(new Map([["plugin.json", files.get("plugin.json")!]]), [undefined, "no skill"]);
refuses(fixture({ "../bad.sh": "text", "README.md": Uint8Array.of(0xff), "NOTICE": "\0", "skills/loose.md": "loose", "skills/write-copy/skill.md": "case", "skills/missing/readme.md": "missing" }),
  ["../bad.sh", "file name"], ["../bad.sh", "hooks"], ["../bad.sh", "scripts"], ["README.md", "UTF-8"], ["NOTICE", "not a text file"], ["skills/loose.md", "own folder"], ["skills/write-copy/skill.md", "upper and lower case"], ["skills/missing/SKILL.md", "missing"]);
const tooMany = Object.fromEntries(Array.from({ length: MAX_PACKAGE_FILES }, (_, i) => [`skills/write-copy/${i}.txt`, i < 5 ? "a".repeat(MAX_PACKAGE_FILE_BYTES + 1) : "a"]));
refuses(fixture(tooMany), [undefined, "200"], [undefined, "512 KiB"], ["skills/write-copy/0.txt", "128 KiB"]);

refuses(fixture({ "skills/write-copy/SKILL.md": "body" }), ["skills/write-copy/SKILL.md", "must start"]);
refuses(fixture({ "skills/write-copy/SKILL.md": "---\n[\n---\n" }), ["skills/write-copy/SKILL.md", "valid YAML"]);
const unsafe = "skills/Bad/SKILL.md";
refuses(fixture({ [unsafe]: "---\nname: wrong\nallowed-tools: []\nhooks: {}\nmcpServers: {}\nmcp-servers: {}\n---\n!`command`\n", ".claude-plugin/plugin.json": '{"version":"2.0.0","hooks":{}}' }),
  ...["folder's name", "folder name", "description", "allowed-tools", "hooks", "mcpServers", "mcp-servers", "runs as a command"].map((text): [string, string] => [unsafe, text]),
  [".claude-plugin/plugin.json", "\"hooks\" is not accepted"], [".claude-plugin/plugin.json", "its version"]);
// Another spelling of such a name is refused too, by the name the file gives it.
const spelled = ["Allowed-Tools", "allowed_tools", "allowedTools", "HOOKS", "MCPServers", "mcp_servers"];
for (const key of spelled)
  refuses(fixture({ "skills/write-copy/SKILL.md": `---\nname: write-copy\ndescription: Write copy.\n${key}: {}\n---\nBody.\n` }), ["skills/write-copy/SKILL.md", `"${key}" is not accepted`]);

// Nothing a harness could run or connect is let through, wherever in the package it lies.
for (const key of ["hooks", "mcpServers", "mcp-servers", "scripts", "commands"]) {
  refuses(fixture({ "plugin.json": JSON.stringify({ ...manifest, [key]: {} }) }), ["plugin.json", `"${key}"`]);
  const claude = readSkillPackage(fixture({ ".claude-plugin/plugin.json": JSON.stringify({ name: manifest.name, version: manifest.version, [key]: {} }) }));
  assert(!claude.ok && claude.problems.every(({ path }) => path === ".claude-plugin/plugin.json"), key);
}
for (const path of ["skills/write-copy/hooks/hooks.json", "skills/write-copy/scripts/note.txt", "skills/write-copy/bin/note.txt", "skills/write-copy/mcp.json", "skills/write-copy/.mcp.json", "skills/write-copy/deep/lsp.json", "ai.cotal/mcp.json"]) {
  const reading = readSkillPackage(fixture({ [path]: "{}" }));
  assert(!reading.ok && reading.problems.some((problem) => problem.path === path), path);
}
refuses(fixture({ "plugin.json": JSON.stringify({ ...manifest, extensions: { "ai.cotal": { operatingModel: "other/model.json" } } }) }), ["plugin.json", "operatingModel"]);
for (const own of [{}, { extensions: { "ai.cotal": { displayName: "Example" } } }])
  refuses(fixture({ "plugin.json": JSON.stringify({ ...manifest, displayName: null, ...own }) }), ["plugin.json", "\"displayName\""]);
for (const extensions of [1, "metadata", [], [{}], { "ai.cotal": "ai.cotal/operating-model.json" }, { "ai.cotal": null }])
  refuses(fixture({ "plugin.json": JSON.stringify({ ...manifest, extensions }) }), ["plugin.json", "\"extensions\""]);

const modelPath = "ai.cotal/operating-model.json";
assert(readSkillPackage(fixture(modelFiles())).ok);
refuses(fixture({ "ai.cotal/writer.md": "guidance" }), [modelPath, "missing"]);
refuses(fixture({ [modelPath]: "broken" }), [modelPath, "valid JSON"]);
refuses(fixture({ ...modelFiles(), [modelPath]: JSON.stringify({ format: "wrong", purpose: "", extra: true, roles: { BAD: {}, missing: {}, badskills: { guidance: "writer.md", skills: false }, unknown: { guidance: "writer.md", skills: ["unknown"] } }, guide: "missing.md", notFor: 1, templates: [], keepApart: [["unknown", "unknown"]], values: { BAD: {}, lead: {} }, choices: { BAD: {}, missing: {}, limit: { default: 2, minimum: 3 }, allowed: { default: "x", allowed: ["y"] }, who: { default: false, chosenBy: 1 } }, fixed: false, uses: [{ package: "no", version: "latest" }], needs: [{ role: "missing", text: "need" }] }) }),
  ...["extra", "format", "purpose", "role name", "must name its guidance", "must be a list of names", "does not hold", "guide", "notFor", "keepApart", "value name", "needs \"ask\"", "choice name", "needs a \"default\"", "minimum", "allowed", "chosenBy", "fixed", "uses", "needs"].map((text): [string, string] => [modelPath, text]));
refuses(fixture({ ...modelFiles(), [modelPath]: JSON.stringify({ ...model, roles: {}, choices: 1, values: 1, needs: 1, uses: 1, templates: 1 }) }),
  ...["roles", "choices", "values", "needs", "uses", "templates"].map((key): [string, string] => [modelPath, `"${key}"`]));
refuses(fixture({ ...modelFiles(), "ai.cotal/writer.md": "{{unknown}}", "skills/check-copy/SKILL.md": skillText("check-copy") }), ["ai.cotal/writer.md", "neither a choice"], ["ai.cotal/skills/check-copy/SKILL.md", "two skills"]);
const reviewer = { ...model, roles: { ...model.roles, reviewer: { guidance: "reviewer.md" } } };
refuses(fixture({ ...modelFiles(), [modelPath]: JSON.stringify(reviewer), "ai.cotal/reviewer.md": "Ask {{lead}}." }), ["ai.cotal/reviewer.md", "nor a value that reviewer is asked for"]);
// A name can be a question for one role and a choice for all. The other role takes the choice.
const both = { ...reviewer, values: { ...model.values, style: { ask: "Which style?", neededBy: ["writer"] } } };
assert(readSkillPackage(fixture({ ...modelFiles(), [modelPath]: JSON.stringify(both), "ai.cotal/reviewer.md": "Write in {{style}} language." })).ok);
refuses(fixture({ ...modelFiles(), [modelPath]: JSON.stringify({ ...model, uses: [{ package: "other", version: "^1.0.0", skills: [] }] }) }), [modelPath, "\"uses\""]);
const uses = [{ package: "other", version: "^1.0.0" }, { package: "other", version: "^1.0.0" }];
refuses(fixture({ ...modelFiles(), [modelPath]: JSON.stringify({ ...model, uses }) }), [modelPath, "\"other\" twice"]);
const versioned = (version: string) => readSkillPackage(fixture({ "plugin.json": JSON.stringify({ ...manifest, version }) })).ok;
for (const version of ["1.0.0-rc.1", "1.0.0-0a", "1.0.0--"]) assert(versioned(version), version);
for (const version of ["1.0.0-01", "1.0.0-.", "1.0.0-a..b", "1.0"]) assert(!versioned(version), version);
console.log("skill package smoke: checksum, valid packages and refusals passed");
