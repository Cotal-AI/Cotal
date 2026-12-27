import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

try {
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
