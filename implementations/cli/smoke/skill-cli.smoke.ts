import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { mintLifecycleUid } from "@cotal-ai/core";
import { SKILL_REPORT_FORMAT, type SelectedSkills, type SkillReport } from "@cotal-ai/core/agent-selection";
import { writeSecretFileAtomic } from "@cotal-ai/core/secret-fs";
import { changeSeatSkills, daemonManagerRoot, FROM_CLOUD_NOTICE, libraryPackagePin, prepareSeatSkills, readSeatSelection, recordMesh, spaceSegment, storedPackage, storedPackageDir } from "@cotal-ai/workspace";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { fixture } from "../../../packages/core/smoke/skill-fixture.js";
import { promisify } from "node:util";
import { HELPER_FILES_NOTICE, reportUpdateNotices } from "../src/commands/update-notices.js";

const root = mkdtempSync(join(tmpdir(), "cotal-skill-cli-"));
const cli = resolve(import.meta.dirname, "../../../bin/dist/cotal.js");
const home = join(root, "home");
const project = join(root, "project");
mkdirSync(join(project, ".cotal"), { recursive: true });
mkdirSync(home);
Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", COTAL_TELEMETRY: "off" });
process.env.COTAL_HOME = join(home, ".cotal");
const opts = { cwd: root, encoding: "utf8" as const, timeout: 20_000 };
const command = (...words: string[]) => [cli, ...words];
const run = (...words: string[]) => JSON.parse(execFileSync(process.execPath, command(...words, "--json"), opts)).result;

/** An agent of the background service lies in a folder that no mesh record names, and the command finds it from any other folder. */
function serviceAgents(local: string) {
  const daemon = join(process.env.COTAL_HOME!, "daemon");
  const start = (agent: string, space: string) => {
    const workspaceRoot = daemonManagerRoot(space, process.env.COTAL_HOME!), lifecycleUid = mintLifecycleUid();
    mkdirSync(workspaceRoot, { recursive: true });
    prepareSeatSkills({ workspaceRoot, lifecycleUid, agent, space, choice: { skills: ["general-skills/hand-over-work"] } });
    return lifecycleUid;
  };
  mkdirSync(join(daemon, "mr", "manager"), { recursive: true });
  mkdirSync(join(daemon, spaceSegment("never-started")), { recursive: true });
  const refusal = (...words: string[]) => {
    try { run("agent", "selection", ...words); return undefined; }
    catch (error) { return JSON.parse((error as { stdout: string }).stdout).error; }
  };
  assert.equal(refusal("hosted")?.code, "TARGET_NOT_FOUND");
  const team = start("hosted", "Team A");
  start(local, "Team A");
  const found = run("agent", "selection", "hosted");
  assert.deepEqual(found.selection.skills.map((entry: { package: string; only?: string[] }) => [entry.package, entry.only]), [["general-skills", ["hand-over-work"]]]);
  assert.equal(refusal(local)?.code, "TARGET_AMBIGUOUS", "one here and one of the service share a name");
  assert.equal(run("agent", "selection", local, "--space", "Team A").selection.agent, local);
  const other = start("hosted", "Team B"), both = refusal("hosted");
  assert.ok(both?.code === "TARGET_AMBIGUOUS" && both.message.includes(`Team A: ${team}`) && both.message.includes(`Team B: ${other}`), JSON.stringify(both));
  assert.equal(refusal("hosted", "--space", "Team C")?.code, "TARGET_NOT_FOUND");
  const permissionChecks = process.platform !== "win32" && process.getuid?.() !== 0;
  if (permissionChecks) {
    chmodSync(daemon, 0);
    const unread = refusal("hosted"), here = run("agent", "selection", local);
    chmodSync(daemon, 0o700);
    assert.ok(unread?.code === "OPERATION_FAILED" && unread.message.includes("EACCES"), `a folder that can't be read isn't a missing agent: ${JSON.stringify(unread)}`);
    assert.equal(here.selection.agent, local, "an agent of this folder is still found");
  }
  rmSync(daemon, { recursive: true });
  return permissionChecks ? 8 : 6;
}

/** What an update from one version to another says about what is on by default since then. */
function updateNotice(previous: string | undefined, current: string, code = 0): string[] {
  const said: string[] = [];
  assert.equal(reportUpdateNotices({ env: { COTAL_UPDATE_PREVIOUS_VERSION: previous }, out: (line) => { said.push(line); } }, current, code), code);
  return said;
}

async function removalReports(dir: string, agent: string, add: SelectedSkills[], report: SkillReport) {
  const observed: string[] = [];
  const personal = report.skills[0]!;
  for (const [state, source, behind] of [
    ["listed", "managed", false], ["listed", "unknown", false], ["unconfirmed", undefined, false], ["listed", undefined, true],
  ] as const) {
    const saved = readSeatSelection(dir)!;
    assert.ok(changeSeatSkills(dir, saved.revision, { add }).ok);
    const revision = saved.revision + 2;
    const pending = promisify(execFile)(process.execPath, command("agent", "selection", agent, "--remove", "example/write-copy", "--json"), opts);
    writeSecretFileAtomic(join(dir, "report.json"), JSON.stringify({ ...report, revision, applied: revision - Number(behind), state,
      skills: [personal, ...(source ? [{ name: personal.name, from: source }] : [])] }));
    observed.push(JSON.parse((await pending).stdout).result.removals[0].state);
  }
  assert.deepEqual(observed, ["Still listed", "Removal not confirmed", "Removal not confirmed", "Removal not confirmed"]);
}

try {
  assert(run("library").packages.some((item: { package: { name: string } }) => item.package.name === "general-skills"));
  const input = join(root, "input");
  for (const [file, contents] of fixture()) {
    mkdirSync(dirname(join(input, file)), { recursive: true });
    writeFileSync(join(input, file), contents);
  }
  assert.equal(run("library", "check", input).packages[0].name, "example");
  assert.equal(run("library", "add", input).packages[0].name, "example");
  assert.equal(run("library", "search", "help", "write-copy").packages[0].package.name, "example");
  assert.deepEqual(run("library").refused, []);
  const stored = storedPackage(libraryPackagePin("example", "1.0.0")!)!;
  const copy = join(storedPackageDir({ package: stored.name, version: stored.version, checksum: stored.checksum }), "plugin.json"), intact = readFileSync(copy);
  writeFileSync(copy, "not JSON");
  const damaged = run("library");
  assert.deepEqual(damaged.refused.map(({ name, version, source }: { name: string; version: string; source: string }) => [name, version, source]), [["example", "1.0.0", "added"]]);
  assert(damaged.packages.some((item: { package: { name: string } }) => item.package.name === "general-skills"));
  assert.match(execFileSync(process.execPath, command("library", "search", "example", "--plain"), opts), /example@1\.0\.0 \(added\) cannot be used: plugin\.json: /);
  writeFileSync(copy, intact);
  assert.deepEqual(run("library").refused, []);
  assert.equal(run("library", "export", "example", join(root, "export")).path, join(root, "export", "example"));
  writeFileSync(join(input, "plugin.json"), "not JSON");
  writeFileSync(join(input, "skills/write-copy/SKILL.md"), "missing frontmatter");
  assert.throws(() => run("library", "add", input), (error) => {
    const text = (error as { stdout?: string; stderr?: string }).stdout ?? "";
    return text.includes("plugin.json") && text.includes("skills/write-copy/SKILL.md");
  });

  const agent = "reader", space = "local", lifecycleUid = mintLifecycleUid();
  recordMesh({ root: project, space, server: "nats://127.0.0.1:1", mode: "open", ts: new Date().toISOString() });
  const launch = prepareSeatSkills({ workspaceRoot: project, lifecycleUid, agent, space, choice: { skills: ["example"] } });
  const originalSkills = readSeatSelection(launch.dir!)!.skills;
  const revision = launch.view.revision;
  assert.equal(run("agent", "selection", agent).selection.revision, revision);
  assert.throws(() => run("agent", "selection", "remote-reader"), (error) => (error as { stdout?: string }).stdout?.includes("remote-reader has no skill list on this computer") === true);
  const serviceCells = serviceAgents(agent);

  const pending = promisify(execFile)(process.execPath, command("agent", "selection", agent, "--remove", "example/write-copy", "--from", String(revision), "--json"), opts);
  const deadline = Date.now() + 8_000;
  while (readSeatSelection(launch.dir!)?.revision === revision && Date.now() < deadline) await delay(50);
  const report: SkillReport = { format: SKILL_REPORT_FORMAT, revision: revision + 1, applied: revision + 1, state: "listed", checkedAt: Date.now(), harness: "Application 1", skills: [{ name: "write-copy", from: "other", path: "/personal/write-copy" }] };
  writeSecretFileAtomic(join(launch.dir!, "report.json"), JSON.stringify(report));
  const result = JSON.parse((await pending).stdout).result;
  assert.deepEqual(result.removals, [{ name: "write-copy", state: "Personal copy still available" }]);
  assert.deepEqual(result.report, report);
  const addModel = promisify(execFile)(process.execPath, command("agent", "selection", agent,
    "--operating-model", "alone-with-notes", "--role", "agent", "--set", "person=Ada", "--set", "notes=notes.md", "--set", "goal=Record progress",
    "--choose", "secondCheckBySomeoneElse=yes", "--limit", "Ask before publishing", "--json"), opts);
  const modelDeadline = Date.now() + 8_000;
  while (readSeatSelection(launch.dir!)?.revision === revision + 1 && Date.now() < modelDeadline) await delay(50);
  writeSecretFileAtomic(join(launch.dir!, "report.json"), JSON.stringify({ ...report, revision: revision + 2, applied: revision + 2 }));
  const modeled = JSON.parse((await addModel).stdout).result;
  assert.equal(modeled.selection.operatingModel.role, "agent");
  assert.equal(modeled.selection.values.person, "Ada");
  assert.equal(modeled.selection.choices.secondCheckBySomeoneElse, "yes");
  assert.deepEqual(modeled.selection.limits, [{ text: "Ask before publishing" }]);
  assert.equal(modeled.guidanceChanged, true);
  // One skill can go while another of the same package comes, but a newer report cannot confirm it.
  const swap = promisify(execFile)(process.execPath, command("agent", "selection", agent, "--add", "general-skills/hand-over-work", "--remove", "general-skills/find-out-what-happened", "--no-operating-model", "--json"), opts);
  const swapDeadline = Date.now() + 8_000;
  while (readSeatSelection(launch.dir!)?.revision === revision + 2 && Date.now() < swapDeadline) await delay(50);
  writeSecretFileAtomic(join(launch.dir!, "report.json"), JSON.stringify({ ...report, revision: revision + 4, applied: revision + 4, skills: [] }));
  const swapped = JSON.parse((await swap).stdout).result;
  assert.deepEqual(swapped.selection.skills.map((entry: { package: string; only?: string[] }) => [entry.package, entry.only]), [["general-skills", ["hand-over-work"]]]);
  // A newer change that failed does not make an applied removal a failed one.
  writeSecretFileAtomic(join(launch.dir!, "report.json"), JSON.stringify({ ...report, revision: revision + 3, applied: revision + 3, skills: [] }));
  const last = promisify(execFile)(process.execPath, command("agent", "selection", agent, "--remove", "general-skills/hand-over-work", "--json"), opts);
  const lastDeadline = Date.now() + 8_000;
  while (readSeatSelection(launch.dir!)?.revision === revision + 3 && Date.now() < lastDeadline) await delay(50);
  writeSecretFileAtomic(join(launch.dir!, "report.json"), JSON.stringify({ ...report, revision: revision + 5, applied: revision + 4, state: "failed", reason: "refused by the application", skills: [] }));
  assert.deepEqual(JSON.parse((await last).stdout).result.removals, [{ name: "hand-over-work", state: "Removal not confirmed" }]);
  await removalReports(launch.dir!, agent, originalSkills, report);
  assert.equal(swapped.removals.find((item: { name: string }) => item.name === "find-out-what-happened").state, "Removal not confirmed");
  const answer = (error: unknown) => (error as { stdout?: string }).stdout ?? "";
  assert.throws(() => run("agent", "selection", agent, "--add", "general-skills/find-out-what-happened", "--remove", "general-skills/find-out-what-happened"), (error) => answer(error).includes("cannot both choose and switch off"));
  assert.throws(() => run("library", "remove", "example@1"), (error) => answer(error).includes("an exact version"));
  assert.equal(run("library", "remove", "example@1.0.0").packages[0].name, "example");
  assert.throws(() => run("library", "remove", "example"), (error) => answer(error).includes('"code":"OPERATION_FAILED","message":"no added package example'));
  for (const previous of ["0.230.0", "0.241.0", undefined, "not-a-version"]) assert.deepEqual(updateNotice(previous, "0.254.0"), [FROM_CLOUD_NOTICE, HELPER_FILES_NOTICE], String(previous));
  for (const previous of ["0.242.0", "0.244.0", "0.253.0"]) assert.deepEqual(updateNotice(previous, "0.254.0"), [FROM_CLOUD_NOTICE], previous);
  for (const [previous, current, code] of [["0.254.0", "0.254.0", 0], ["0.254.0", "0.255.0", 0], ["0.253.0", "0.254.0", 1]] as const)
    assert.deepEqual(updateNotice(previous, current, code), [], `${previous} to ${current}, exit ${code}`);
  console.log("skill CLI smoke: library commands, local selection, the background service's agents, removals and personal reports passed");
  emitSentinel({ passed: 26 + serviceCells, failed: 0 });
} finally { rmSync(root, { force: true, recursive: true }); }
