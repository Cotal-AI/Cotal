// Trial, not for merge: keep three published releases, one after the other, as an update does, and measure the folder.
// Runs the built execution store of the commit it is given, once from main and once from the change.
import { execFileSync } from "node:child_process";
import { cpSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const [label, dist, packages, scratch, ...versions] = process.argv.slice(2);
const { describeExecutionGeneration, retainExecutionGeneration, writeExecutionDescriptor } = await import(pathToFileURL(join(dist, "execution-store.js")));
const { selectExecutionProgram, executionStore } = await import(pathToFileURL(join(dist, "cotal.js")));
const say = (name, value) => console.log(`PROBE ${label} ${name}: ${JSON.stringify(value)}`);
// What the disk really holds: `du` counts a cloned file in full.
const used = () => { execFileSync("sync"); return Number(execFileSync("df", ["-kP", scratch], { encoding: "utf8" }).trim().split("\n").at(-1).split(/\s+/)[2]); };
const installed = join(scratch, label, "lib/node_modules/cotal-ai"), of = version => join(packages, version, "lib/node_modules/cotal-ai");
mkdirSync(join(scratch, label, "lib/node_modules"), { recursive: true });
cpSync(of(versions[0]), installed, { recursive: true, verbatimSymlinks: true });
const kept = [], start = used(); let before = start;
for (const version of versions) {
  const began = Date.now(), generation = retainExecutionGeneration(installed, of(version)), ms = Date.now() - began;
  writeExecutionDescriptor(installed, describeExecutionGeneration(installed, generation));
  kept.push(generation);
  const verifyBegan = Date.now(), selected = selectExecutionProgram(installed);
  const store = used();
  let linked = 0; const walk = dir => { for (const entry of readdirSync(dir, { withFileTypes: true })) { const path = join(dir, entry.name); if (entry.isDirectory()) walk(path); else if (entry.isFile() && lstatSync(path).nlink !== 1) linked++; } }; walk(generation.root);
  say(version, { addedMB: Math.round((store - before) / 1024), storeMB: Math.round((store - start) / 1024), keptInMs: ms, verifiedInMs: Date.now() - verifyBegan, selected: selected.root === generation.root, linked });
  before = store;
}
// Each version still answers from its own folder, and the newest one also after the others are gone.
const answers = kept.map(generation => execFileSync(process.execPath, [join(generation.root, "dist/cotal.js"), "--version"], { encoding: "utf8", env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" } }).split("\n")[0]);
say("each version answers", answers);
for (const old of kept.slice(0, -1)) rmSync(join(executionStore(installed), old.id), { recursive: true });
say("newest alone", { selected: selectExecutionProgram(installed).root === kept.at(-1).root, storeMB: Math.round((used() - start) / 1024) });
