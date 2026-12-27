import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { readSeatSkillReport, skillStoreDir, storedPackageDir } from "@cotal-ai/workspace";
import { privateSkillsHome, refused, skillsFixture, successful, workerTarget } from "./_remote-skills.js";
import { skillModel, until } from "../../extensions/connector-opencode/smoke/_skill-model.js";

const binary = process.env.OPENCODE2_BIN;
assert.ok(binary, "Set OPENCODE2_BIN to the OpenCode 2 executable.");
const home = privateSkillsHome();
const model = await skillModel();
const project = join(home.root, "project");
mkdirSync(project);
const config = JSON.stringify({
  enabled_providers: ["smoke"], model: "smoke/echo", small_model: "smoke/echo",
  provider: { smoke: { npm: "@ai-sdk/openai-compatible", name: "Smoke", options: { baseURL: model.baseURL },
    models: { echo: { name: "Echo", tool_call: true, limit: { context: 128_000, output: 4096 } } },
  } },
});
writeFileSync(join(project, "opencode.json"), config);
const openCodeConfig = join(home.env.XDG_CONFIG_HOME!, "opencode");
mkdirSync(openCodeConfig, { recursive: true });
writeFileSync(join(openCodeConfig, "opencode.json"), config);
const binaryDir = join(home.root, "bin");
mkdirSync(binaryDir);
symlinkSync(binary, join(binaryDir, "opencode"));
home.env.COTAL_OPENCODE_BIN = binary;
home.env.PATH = [binaryDir, dirname(binary), home.env.PATH ?? ""].join(delimiter);
Object.assign(process.env, home.env);

let fixture: Awaited<ReturnType<typeof skillsFixture>> | undefined;
try {
  fixture = await skillsFixture(home, "10m");
  await import("@cotal-ai/connector-opencode");
  process.argv[1] = resolve("bin/dist/cotal.js");
  process.execArgv = [];
  const manager = await fixture.nativeManager();
  fixture.grant("skills", ["agent-skills"]);
  const id = manager.state.instanceId;
  const view = await fixture.view("skills", id);
  const peer = await fixture.openPeer();
  const name = "proof_worker";
  const agentId = `${fixture.owner}.${name}`;
  const spawn = await fixture.spaceCommand(["spawn", "--on", id, "--harness", "opencode", "--name", name,
    "--model", "smoke/echo", "--cwd", project, "--no-events", "--detach"]);
  assert.equal(spawn.result?.readiness, "joined", JSON.stringify(spawn));
  const target = await workerTarget(fixture, id, name);
  const turn = async (marker: string) => {
    await peer.unicast(agentId, marker);
    return await model.offer(marker);
  };
  const wanted = /<name>fix-a-bug<\/name>/;
  assert.ok((await turn("REMOTE_SKILL_BEFORE")).every((message) => !wanted.test(message)));
  const { packages } = successful(await view.ask("skill-packages"));
  const pin = packages.find(({ name }: { name: string }) => name === "coding-skills");
  assert.ok(pin);
  const from = successful(await view.ask("agent-skills", {}, target)).selection.revision;
  const { version, checksum } = pin;
  assert.ok(!existsSync(skillStoreDir()), "The computer has never used a package.");
  const add = [{ package: pin.name, version, checksum, only: ["fix-a-bug"] }];
  const change = () => view.ask("change-agent-skills", { from, change: { add } }, target);
  refused(await view.ask("change-agent-skills", { from, change: {
    add: [{ ...add[0]!, checksum: `sha256:${"a".repeat(64)}` }],
  } }, target), "failed-precondition", "package");
  assert.ok(!existsSync(skillStoreDir()), "A different checksum did not copy the catalog package.");
  const gate = fixture.pauseIdp(3);
  const denied = change();
  try {
    await Promise.race([gate.arrived, denied.then((reply) => { throw new Error(JSON.stringify(reply)); })]);
    assert.ok(!existsSync(skillStoreDir()), "Nothing was copied while the final check waited.");
    await fixture.command(["host", "skills", "deny"]);
  } finally { gate.release(); }
  refused(await denied, "failed-precondition", "switched-off");
  assert.ok(!existsSync(skillStoreDir()), "The refused change did not copy the catalog package.");
  assert.equal(successful(await view.ask("agent-skills", {}, target)).selection.revision, from);
  await fixture.command(["host", "skills", "allow"]);
  const blocked = storedPackageDir(add[0]!);
  mkdirSync(blocked, { recursive: true });
  refused(await change(), "internal", undefined, "unknown");
  assert.equal(successful(await view.ask("agent-skills", {}, target)).selection.revision, from);
  rmSync(blocked, { recursive: true });
  assert.equal(successful(await change()).selection.revision, from + 1);
  const report = async (revision: number) => await until(async () => {
    const data = successful(await view.ask("agent-skills", {}, target));
    const report = data.report;
    if (report?.revision !== revision) return;
    assert.ok(!["failed", "needs-restart"].includes(report.state), JSON.stringify(report));
    if (report.state === "listed") return report;
  }, `listed skill revision ${revision}`);
  const added = await turn("REMOTE_SKILL_ADDED");
  if (!added.some((message) => wanted.test(message))) {
    console.error("Recorded skill offer:", added.filter((message) => /<available_skills>|fix-a-bug/.test(message)).map((message) => message.slice(-2500)));
    console.error("Local skill report:", readSeatSkillReport(fixture.dir(target.lifecycleUid)));
    assert.fail(`No new skill in the next request: ${JSON.stringify(await report(from + 1))}`);
  }
  console.log("remote-skills OpenCode 2: a catalog pin worked from an empty store; refusals copied nothing and a failed copy kept the revision");
  assert.equal(successful(await view.ask("change-agent-skills", { from: from + 1, change: { remove: [{ package: pin.name }] } }, target)).selection.revision, from + 2);
  const removed = await turn("REMOTE_SKILL_REMOVED");
  assert.ok(removed.some((message) => message.includes("no longer available and must not be used: fix-a-bug")), "The next request did not withdraw the skill.");
  assert.ok(!(await report(from + 2)).skills.some(({ name }: { name: string }) => name === "fix-a-bug"));
  assert.equal((await workerTarget(fixture, id, name)).lifecycleUid, target.lifecycleUid);
  console.log("remote-skills OpenCode 2: the next model request showed the addition and the removal on the same lifecycle");
  const sleeping = await until(async () => {
    const reply = await manager!.manager.sleep(name);
    if (reply.ok) return reply;
    assert.equal(reply.code, "LIFECYCLE_BLOCKED", JSON.stringify(reply));
  }, "OpenCode is idle and asleep");
  assert.ok(sleeping.ok);
  assert.equal(successful(await view.ask("change-agent-skills", { from: from + 2, change: {
    add: [{ package: pin.name, version, checksum, only: ["fix-a-bug"] }],
  } }, target)).selection.revision, from + 3);
  const woke = await manager.manager.wake(name);
  if (!woke.ok) {
    const bootDir = join(fixture.participant, ".cotal", "opencode-boot");
    for (const log of readdirSync(bootDir).filter((entry) => entry.startsWith(`${name}.`)))
      console.error(readFileSync(join(bootDir, log), "utf8").slice(-3500));
  }
  assert.ok(woke.ok, JSON.stringify(woke));
  assert.ok((await turn("REMOTE_SKILL_WOKE")).some((message) => wanted.test(message)), "The sleeping change did not take effect after wake.");
  const { name: modelPackage, version: modelVersion, checksum: modelChecksum } = packages.find(({ name }: { name: string }) => name === "alone-with-notes");
  const operatingModel = { package: modelPackage, version: modelVersion, checksum: modelChecksum, role: "agent" };
  assert.ok(!existsSync(storedPackageDir(operatingModel)));
  const modeled = successful(await view.ask("change-agent-skills", { from: from + 3, change: {
    operatingModel, values: { person: "Ada", notes: "notes.md", goal: "Record progress" },
  } }, target));
  assert.deepEqual(modeled.selection.operatingModel, operatingModel);
  assert.match(readFileSync(join(fixture.dir(target.lifecycleUid), "guidance.md"), "utf8"), /You work alone for one person: Ada\./);
  await fixture.spaceCommand(["stop", name, "--on", id]);
  console.log("remote-skills OpenCode 2: a change made during sleep appeared after wake");
} finally {
  await fixture?.cleanup();
  await model.close();
  if (!fixture) rmSync(home.root, { recursive: true, force: true });
}
