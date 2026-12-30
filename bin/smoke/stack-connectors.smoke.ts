import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discardLaunchArtifacts, mintLifecycleUid, parseAgentFileSource, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import { type AgentConfig } from "@cotal-ai/connector-core";
import { changeSeatSkills, personaSkillChoice, prepareSeatSkills, previewSeatSkills } from "@cotal-ai/workspace";
import { claudeConnector } from "@cotal-ai/connector-claude-code";
import { opencodeConnector } from "@cotal-ai/connector-opencode";
import { codexConnector } from "@cotal-ai/connector-codex";
import { hermesConnector } from "@cotal-ai/connector-hermes";
import { jcodeConnector } from "@cotal-ai/connector-jcode";
import { piConnector } from "@cotal-ai/pi";
import { seatSkillsForLine } from "../../extensions/connector-opencode/src/seat-own-env.js";
import { setupProfile } from "../../extensions/connector-hermes/src/launch.js";
import { codexSkillsRoot } from "../../extensions/connector-codex/src/seat-skills.js";
import { jcodeSeatHome } from "../../extensions/connector-jcode/src/session-fork.js";
import { emitSentinel } from "@cotal-ai/smoke-kit";

const root = mkdtempSync(join(tmpdir(), "cotal-stack-connectors-"));
const artifacts: LaunchSpec[] = [];
for (const variable of ["COTAL_HOME", "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
  process.env[variable] = join(root, variable);
  mkdirSync(process.env[variable]!);
}
const persona = parseAgentFileSource("---\nname: seat\nstacks: [coding]\n---\n", "seat.md");
const choice = personaSkillChoice(persona);
const base = { space: "proof", id: "local", events: false, servers: "nats://127.0.0.1:1", workspaceRoot: root, cwd: root };

/** The folders a Claude Code launch lets the agent read without asking. */
const readable = (spec: LaunchSpec) => spec.args.filter((arg, index) => spec.args[index - 1] === "--allowedTools" && arg.startsWith("Read(") && !arg.includes("cotal-claude-images-")).sort();

function where(harness: string, opts: LaunchOpts, spec: LaunchSpec): string {
  const dir = opts.skills!.dir!;
  const links = join(dir, "links");
  if (harness === "claude") {
    const plugins = join(dir, "plugins");
    assert(spec.args.some((arg, index) => arg === plugins && spec.args[index - 1] === "--plugin-dir"));
    return join(plugins, "coding", "skills");
  }
  if (harness === "opencode") {
    const config = JSON.parse(spec.env!.OPENCODE_CONFIG_CONTENT!);
    assert.deepEqual(config.skills, [links]);
    assert.deepEqual(seatSkillsForLine(config, 1).skills, { paths: [links] });
    return links;
  }
  if (harness === "pi") {
    assert(spec.args.some((arg, index) => arg === links && spec.args[index - 1] === "--skill"));
    return links;
  }
  if (harness === "codex") return codexSkillsRoot(opts);
  if (harness === "jcode") return join(jcodeSeatHome(root, opts.space, opts.name), "skills");
  const config: AgentConfig = { space: base.space, name: opts.name, servers: base.servers, tls: false, kind: "agent", subscribe: [], allowSubscribe: [], allowPublish: [] };
  const profile = join(root, "hermes-profile");
  setupProfile(profile, { model: "vendor/model", config, skills: [links] });
  assert(readFileSync(join(profile, "config.yaml"), "utf8").includes(links));
  return links;
}

try {
  writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node" } } }));
  assert.throws(() => previewSeatSkills("seat", { skills: ["no-such-package"] }), /seat.*no-such-package/);
  for (const connector of [claudeConnector, opencodeConnector, piConnector, hermesConnector, jcodeConnector, codexConnector]) {
    const name = `${connector.name}1`;
    const seat = { workspaceRoot: root, space: base.space, lifecycleUid: mintLifecycleUid(), agent: name, choice };
    const skills = prepareSeatSkills(seat);
    const opts = { ...base, name, model: connector.name === "hermes" ? "vendor/model" : undefined, lifecycleUid: seat.lifecycleUid, skills };
    const launch = await connector.buildLaunch(opts);
    artifacts.push(launch);
    assert.equal(launch.env?.COTAL_SKILLS_DIR, skills.dir);
    const folder = where(connector.name, opts, launch);
    assert.equal(skills.view.skills.length, 17);
    assert.deepEqual(readdirSync(folder).sort(), skills.view.skills.map(({ name }) => name).sort());
    for (const skill of skills.view.skills) assert.equal(realpathSync(join(folder, skill.name)), realpathSync(skill.path));
    if (connector.name === "claude")
      assert.deepEqual(readable(launch), [join(skills.dir!, "plugins"), ...skills.view.skills.map(({ path }) => realpathSync(path))].map((dir) => `Read(/${dir}/**)`).sort());

    assert(changeSeatSkills(skills.dir!, skills.view.revision, { remove: [{ package: "coding" }] }).ok);
    const restart = await connector.buildLaunch({ ...opts, skills: prepareSeatSkills(seat) });
    artifacts.push(restart);
    assert(!existsSync(folder) || !readdirSync(folder).length);
    assert.deepEqual(readable(restart), []);
    console.log(`${connector.name}: all 17 legacy coding skills, then none after a fresh launch`);
  }
  process.env.COTAL_HERMES_ADOPT_HOME = root;
  assert.throws(() => hermesConnector.buildLaunch({ ...base, name: "hermes-personal", model: "vendor/model", skills: previewSeatSkills("hermes-personal", choice) }), /hermes.*COTAL_HERMES_ADOPT_HOME/);
  console.log("stack connectors smoke: all launch paths passed");
  emitSentinel({ passed: 8, failed: 0 });
} finally {
  for (const spec of artifacts) discardLaunchArtifacts(spec.artifacts);
  rmSync(root, { force: true, recursive: true });
}
