import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { mintLifecycleUid } from "@cotal-ai/core";
import { addPackage, exportPackage, isExactVersion, libraryPackages, parsePackageReference, pinPackage, readLocalPackage, removePackage, SkillPackageError, storedPackage, storedPackageDir } from "../src/skill-library.js";
import { fixture, manifest, skillText } from "../../core/smoke/skill-fixture.js";

const root = mkdtempSync(join(tmpdir(), "cotal-skill-library-"));
process.env.COTAL_HOME = join(root, "home");
const input = join(root, "input");
const write = (version: string, body?: string) => {
  for (const [path, bytes] of fixture({ "plugin.json": JSON.stringify({ ...manifest, version }), "skills/write-copy/SKILL.md": skillText("write-copy", body) })) {
    const file = join(input, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }
};

/** An installed Cotal in which one shipped package can't be used: the others are listed and an agent can start with them. */
async function checkDamagedShippedPackage(): Promise<void> {
  const home = join(import.meta.dirname, ".."), installed = join(root, "installed");
  for (const part of ["package.json", "src", "skill-packages", "stacks"]) cpSync(join(home, part), join(installed, part), { recursive: true });
  symlinkSync(join(home, "node_modules"), join(installed, "node_modules"), "junction");
  const load = (file: string) => import(pathToFileURL(join(installed, "src", file)).href);
  const library = await load("skill-library.ts") as typeof import("../src/skill-library.js");
  const seats = await load("seat-skills.ts") as typeof import("../src/seat-skills.js");
  const name = "alone-with-notes", folder = join(installed, "skill-packages", name);
  const everyName = [...readdirSync(join(installed, "skill-packages")), ...readdirSync(join(installed, "stacks"))].sort();
  assert.deepEqual(library.libraryPackages().map(({ package: pkg }) => pkg.name).sort(), everyName);
  const workspaceRoot = join(root, "work");
  mkdirSync(workspaceRoot);
  const start = (choice: Parameters<typeof seats.prepareSeatSkills>[0]["choice"]) => seats.prepareSeatSkills({ workspaceRoot, lifecycleUid: mintLifecycleUid(), agent: "reader", space: "local", choice });
  const alone = { operatingModel: { use: name, role: "agent", values: { person: "Mara", notes: "notes.md", goal: "one page" } } };
  const skipModes = process.getuid?.() === 0 || process.platform === "win32";
  const cases: [string, RegExp, () => void][] = [
    ["its Markdown files are missing", /GUIDE\.md/, () => {
      for (const file of readdirSync(folder, { recursive: true, encoding: "utf8" })) if (file.endsWith(".md")) rmSync(join(folder, file));
    }],
    ["it holds a link", /LICENSE: links and special files/, () => { rmSync(join(folder, "LICENSE")); symlinkSync(join(folder, "plugin.json"), join(folder, "LICENSE"), "file"); }],
    ...(skipModes ? [] : [
      ["one of its files can't be read", /plugin\.json: cannot open the file/, () => chmodSync(join(folder, "plugin.json"), 0)],
      ["one of its folders can't be read", /ai\.cotal\/: cannot read the folder/, () => chmodSync(join(folder, "ai.cotal"), 0)],
    ] as [string, RegExp, () => void][]),
  ];
  const failures: string[] = [];
  for (const [label, reason, damage] of cases) {
    damage();
    try {
      assert.deepEqual(library.libraryPackages().map(({ package: pkg }) => pkg.name).sort(), everyName.filter((other) => other !== name));
      assert(start({ skills: ["coding-skills"] }).view.skills.length > 0);
      assert.throws(() => start(alone), reason);
      assert.deepEqual(library.readLibrary().refused.map(({ name: refused, source, problems }) => [refused, source, problems.some(({ path, problem }) => reason.test(`${path}: ${problem}`))]), [[name, "shipped", true]]);
      assert.equal(library.libraryPackagePin("coding-skills", "9.9.9"), undefined);
      assert.throws(() => library.libraryPackagePin(name, "1.0.0"), reason);
    } catch (error) { failures.push(`${label}: ${(error as Error).message.split("\n")[0]}`); }
    for (const locked of ["plugin.json", "ai.cotal"]) if (!skipModes) chmodSync(join(folder, locked), 0o755);
    rmSync(folder, { recursive: true, force: true });
    cpSync(join(home, "skill-packages", name), folder, { recursive: true });
  }
  assert.deepEqual(failures, []);

  // A package with an intact stored copy stays usable beside one that still needs its shipped copy.
  const pins = ["coding-skills", "general-skills"].map((wanted) => {
    const { version, checksum } = library.libraryPackages().find(({ package: pkg }) => pkg.name === wanted)!.package;
    return { package: wanted, version, checksum };
  });
  assert.deepEqual(pins.map((pin) => library.storedPackage(pin)?.name), ["coding-skills", undefined]);
  rmSync(join(installed, "skill-packages", "coding-skills", "plugin.json"));
  assert.deepEqual(library.readLibrary().refused.map(({ name: refused }) => refused), ["coding-skills"]);
  const { dir, view } = start({ skills: [] }), allowed = async () => () => {};
  const changed = await seats.changeSeatSkillsGuarded(dir!, view.revision, { add: pins }, { beforeRead: allowed, beforeWrite: allowed, writing: () => {} });
  assert(changed.ok);
  assert.deepEqual(changed.stored.selection.skills, pins);
  assert.equal(library.storedPackage(pins[1]!)?.name, "general-skills");
  assert(start(alone).guided);
}

try {
  await checkDamagedShippedPackage();
  const shipped = new Map(libraryPackages().map(({ package: pkg, source }) => [pkg.name, source]));
  for (const name of ["general-skills", "coding-skills", "coding"]) assert.equal(shipped.get(name), "shipped");
  write("1.0.0");
  const v1 = addPackage(input);
  assert.deepEqual(addPackage(input), v1);
  write("1.0.0", "Revised.");
  assert.throws(() => addPackage(input), /another text.*new version/);
  write("2.0.0", "Revised.");
  const v2 = addPackage(input);
  assert.equal(pinPackage(parsePackageReference("example")).package.checksum, v2.checksum);
  assert.equal(pinPackage(parsePackageReference("example@^1.0.0/write-copy")).package.checksum, v1.checksum);
  assert.throws(() => pinPackage(parsePackageReference("absent")), /no package called absent/);
  assert.throws(() => pinPackage(parsePackageReference("example@3.0.0")), /not 3\.0\.0; leave the version out to use the newest one$/);
  for (const ref of ["../escape", "example@bogus", "example@01.2.3", "example/too/much"]) assert.throws(() => parsePackageReference(ref));
  const folder = join(root, "exported");
  assert.deepEqual(exportPackage({ package: "example", version: "1.0.0" }, folder), v1);
  assert.deepEqual(readLocalPackage(join(folder, "example")).package, v1);
  assert.throws(() => exportPackage({ package: "example" }, folder), /EEXIST/);
  assert.throws(() => removePackage("coding"), /no added package/);
  const v1Pin = pinPackage({ package: "example", version: "1.0.0" }).pin;
  assert.deepEqual(removePackage("example", "1.0.0"), [v1]);
  assert.deepEqual(storedPackage(v1Pin), v1);
  const v2Pin = pinPackage({ package: "example" }).pin;
  assert.deepEqual(removePackage("example"), [v2]);
  const changed = join(storedPackageDir(v2Pin), "skills/write-copy/SKILL.md");
  writeFileSync(changed, skillText("write-copy", "Changed after storage."));
  assert.equal(storedPackage(v2Pin), undefined);
  assert.throws(() => addPackage(input), /stored copy.*was changed/);
  // A version keeps its text while its stored copy is damaged.
  rmSync(storedPackageDir(v2Pin), { force: true, recursive: true });
  addPackage(input);
  writeFileSync(changed, skillText("write-copy", "Changed after storage."));
  write("2.0.0", "Another text.");
  assert.throws(() => addPackage(input), /another text.*new version/);
  write("2.0.0", "Revised.");
  // A copy that is no longer a package hides itself only, and its entry can still be taken out.
  const names = () => libraryPackages().map(({ package: pkg }) => pkg.name);
  rmSync(storedPackageDir(v2Pin), { force: true, recursive: true });
  assert.deepEqual(addPackage(input), v2);
  writeFileSync(join(storedPackageDir(v2Pin), "plugin.json"), "not JSON");
  assert.equal(storedPackage(v2Pin), undefined);
  assert(names().includes("coding-skills") && !names().includes("example"));
  assert.deepEqual(removePackage("example"), [{ name: "example", version: "2.0.0", checksum: v2.checksum }]);
  assert.throws(() => removePackage("example"), /no added package/);
  assert(isExactVersion("1.0.0-rc.1") && ["1", "1.0", "^1.0.0", "1.x"].every((version) => !isExactVersion(version)));

  const link = join(input, "README.md");
  symlinkSync(join(input, "plugin.json"), link, "file");
  if (process.platform !== "win32") chmodSync(join(input, "plugin.json"), 0o700);
  assert.throws(() => readLocalPackage(input), (error) => error instanceof SkillPackageError &&
    error.problems.some(({ path, problem }) => path === "README.md" && problem.includes("links")) &&
    (process.platform === "win32" || error.problems.some(({ path, problem }) => path === "plugin.json" && problem.includes("executable"))));
  assert.throws(() => readLocalPackage(join(root, "absent")), /not a folder/);
  console.log("skill library smoke: shipped packages, versions, copy integrity and refusals passed");
} finally { rmSync(root, { force: true, recursive: true }); }
