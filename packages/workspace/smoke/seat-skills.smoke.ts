import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mintLifecycleUid } from "@cotal-ai/core";
import { removeSeatStore } from "@cotal-ai/core/seat-store";
import type { SkillPackage } from "@cotal-ai/core/skill-package";
import { readLocalRecordSource } from "../src/local-record-source.js";
import { changeSeatSkills, localSkillAgents, operatingModelChange, prepareSeatSkills, previewSeatSkills, readSeatSelection, seatSkillsDir } from "../src/seat-skills.js";
import { addPackage, pinPackage, skillStoreDir, storedPackageDir } from "../src/skill-library.js";
import { fixture, model as exampleModel, modelFiles } from "../../core/smoke/skill-fixture.js";

const root = mkdtempSync(join(tmpdir(), "cotal-seat-skills-"));
process.env.COTAL_HOME = join(root, "home");
const seat = (agent: string) => ({ workspaceRoot: root, lifecycleUid: mintLifecycleUid(), agent, space: "local", choice: { skills: ["general-skills", "coding-skills"] } });
const snapshot = (dir: string) => readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name)), statSync(join(dir, name)).mtimeMs]);

try {
  const a = seat("a"), b = seat("b");
  const v = previewSeatSkills(a.agent, a.choice, a);
  assert(v.view.skills.length > 1);
  assert(!existsSync(skillStoreDir()));
  assert(!existsSync(join(root, ".cotal")));
  const live = prepareSeatSkills(a);
  const sibling = prepareSeatSkills(b);
  const untouched = snapshot(sibling.dir!);
  assert.equal(localSkillAgents(root, a.agent, a.space)[0]?.lifecycleUid, a.lifecycleUid);
  assert.deepEqual(localSkillAgents(root, a.agent, "remote"), []);
  // Another agent's damaged record does not hide this one.
  const damaged = seatSkillsDir(root, mintLifecycleUid());
  mkdirSync(damaged, { recursive: true });
  writeFileSync(join(damaged, "agent.json"), "not JSON");
  assert.equal(localSkillAgents(root, a.agent).length, 1);
  assert.throws(() => localSkillAgents(root, "nobody"), /cannot read .*agent\.json/);
  rmSync(damaged, { recursive: true });
  // An Operating Model never leaves the agent with a version of a package that it does not take.
  const pinned = (name: string, version: string) => ({ package: name, version, checksum: `sha256:${"0".repeat(64)}` });
  const model = (version: string, skills?: string[]) => operatingModelChange({ use: "model", role: "writer" },
    { ...readSeatSelection(live.dir!)!, skills: [{ ...pinned("used", "1.2.0"), only: ["one"] }] },
    () => ({ pin: pinned("model", "1.0.0"), package: { operatingModel: { uses: [{ package: "used", version, skills }] } } as unknown as SkillPackage }));
  assert.deepEqual(model("^1.0.0", ["two"]).add, [{ ...pinned("used", "1.2.0"), only: ["one", "two"] }]);
  assert.deepEqual(model("^1.0.0").add, [pinned("used", "1.2.0")]);
  assert.throws(() => model("^2.0.0", ["two"]), /model@1\.0\.0 needs used \^2\.0\.0, and the agent has 1\.2\.0/);
  // When the library has no such version either, the refusal names the Operating Model: nobody wrote a version to leave out.
  const uses = [{ package: "general-skills", version: "^99.0.0" }];
  assert.throws(() => operatingModelChange({ use: "model", role: "writer" }, { ...readSeatSelection(live.dir!)!, skills: [] },
    (reference) => reference.package === "model" ? { pin: pinned("model", "1.0.0"), package: { operatingModel: { uses } } as unknown as SkillPackage } : pinPackage(reference)),
  /^Error: model@1\.0\.0 needs general-skills \^99\.0\.0, and the library has [0-9.]+$/);
  const result = changeSeatSkills(live.dir!, live.view.revision, { remove: [{ package: "general-skills" }] });
  assert(result.ok);
  assert.deepEqual(snapshot(sibling.dir!), untouched);
  const before = snapshot(live.dir!);
  const preview = previewSeatSkills(a.agent, { skills: ["wrong-package"] }, a);
  assert(!preview.view.skills.some(({ package: pkg }) => pkg === "general-skills"));
  assert.deepEqual(snapshot(live.dir!), before);
  assert.deepEqual(prepareSeatSkills(a).view, preview.view);
  assert.equal(readSeatSelection(live.dir!)?.revision, result.stored.selection.revision);
  // A record that another process replaces again and again is always read, though a single read of it is refused at times.
  // Not on Windows, where a file that another process has open can refuse to be replaced.
  if (process.platform !== "win32") {
    const record = join(live.dir!, "selection.json"), replacing = spawn(process.execPath, ["-e", `
      const { readFileSync, renameSync, writeFileSync } = require("node:fs"), path = process.argv[1], bytes = readFileSync(path);
      process.stdout.write("ready");
      setInterval(() => { writeFileSync(path + ".next", bytes, { mode: 0o600 }); renameSync(path + ".next", path); }, 0);`, record], { stdio: ["ignore", "pipe", "inherit"] });
    const ended = once(replacing, "exit");
    let refused = 0;
    try {
      await Promise.race([once(replacing.stdout, "data"), ended]);
      for (const end = Date.now() + 30_000; refused < 50 && Date.now() < end; await new Promise(setImmediate)) {
        assert(replacing.exitCode === null && replacing.signalCode === null, "the replacing process ended by itself");
        try { readLocalRecordSource(record, 1024 * 1024, true); } catch (error) { assert.match(String(error), /changed while it was read/); refused++; }
        assert.equal(readSeatSelection(live.dir!)?.revision, result.stored.selection.revision);
      }
    } finally { replacing.kill(); await ended; rmSync(`${record}.next`, { force: true }); }
    assert(refused >= 50, `control: a single read was refused ${refused} times`);
  }
  // A connector learns before any file is written that the agent also has standing guidance.
  const limited = seat("limited"), plain = prepareSeatSkills(limited);
  assert.deepEqual([previewSeatSkills(limited.agent, limited.choice).guided, plain.guided], [false, false]);
  assert(changeSeatSkills(plain.dir!, plain.view.revision, { limits: [{ text: "Ask first" }] }).ok);
  assert.deepEqual([previewSeatSkills(limited.agent, limited.choice, limited).guided, prepareSeatSkills(limited).guided], [true, true]);
  // The templates of an Operating Model reach the agent also when the role's own guidance is blank.
  for (const [path, bytes] of fixture({ ...modelFiles({ ...exampleModel, templates: ["brief.md"] } as typeof exampleModel), "ai.cotal/writer.md": " \n", "ai.cotal/brief.md": "Brief\n" })) {
    mkdirSync(dirname(join(root, "example", path)), { recursive: true });
    writeFileSync(join(root, "example", path), bytes);
  }
  addPackage(join(root, "example"));
  const templated = prepareSeatSkills({ ...seat("templated"), choice: { operatingModel: { use: "example", role: "writer", values: { lead: "Ada" } } } });
  assert.equal(readFileSync(join(templated.dir!, "guidance.md"), "utf8"),
    `Templates for this way of working: ${join(storedPackageDir(pinPackage({ package: "example" }).pin), "ai.cotal", "brief.md")}\n`);
  assert.throws(() => operatingModelChange({ use: "general-skills/example", role: "writer" }, result.stored.selection), /without \/example/);
  assert.throws(() => prepareSeatSkills({ ...seat("invalid"), choice: { skills: ["absent"] } }), /invalid.*absent/);
  const skill = preview.view.skills[0]!;
  writeFileSync(join(skill.path, "SKILL.md"), `${readFileSync(join(skill.path, "SKILL.md"), "utf8")}\nChanged.\n`);
  assert.throws(() => prepareSeatSkills(a), /skill list for a.*cannot be used/);
  assert.throws(() => pinPackage({ package: skill.package }), /stored copy.*was changed/);
  writeFileSync(join(live.dir!, "selection.json"), '{"selection":null}');
  assert.throws(() => prepareSeatSkills(a), /skill list for a.*selection.json/s);
  assert.throws(() => previewSeatSkills(a.agent, a.choice, a), /skill list for a.*selection.json/s);
  rmSync(join(live.dir!, "selection.json"));
  assert.throws(() => prepareSeatSkills(a), /skill list for a.*selection.json is missing/s);
  removeSeatStore(root, a.lifecycleUid);
  assert(!existsSync(live.dir!));
  assert.deepEqual(snapshot(sibling.dir!), untouched);
  const replaced = process.platform === "win32" ? "" : " a record replaced under its reader,";
  console.log(`seat skills smoke: read-only preview, isolated changes,${replaced} retirement and corrupt list refusal passed`);
  if (!replaced) console.log("seat skills smoke: a record replaced under its reader is not checked on Windows");
} finally { rmSync(root, { force: true, recursive: true }); }
