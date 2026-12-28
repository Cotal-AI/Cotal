import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { addPackage, cacheConnector, changeSeatSkills, extensionsDir, pinSkillReferences, readSeatSkillReport, saveExtensionsManifest, seatSkillsDir } from "@cotal-ai/workspace";
import { openLiveMesh } from "@cotal-ai/workspace/owner-session";
import { assertSmokeSandboxDown, freePort, recordSmokeSandbox, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { startMockProvider, type MockProvider } from "../../packages/workspace/smoke/live-conformance/mock-provider.js";
import { claudeConnector } from "../../extensions/connector-claude-code/src/extension.js";
import { ClaudeStructuredTransport, structuredArgs } from "../../extensions/connector-claude-code/src/structured-transport.js";

const repo = join(import.meta.dirname, "../..");
const root = realpathSync(mkdtempSync(join(tmpdir(), "claude-skills-")));
const home = join(root, "home"), work = join(root, "work"), xdg = join(root, "config"), cotalHome = join(root, "cotal");
const personal = "Personal skill proof description";
const second = "New skill version proof description";
const shipped = (JSON.parse(readFileSync(new URL("../../packages/workspace/skill-packages/coding-skills/plugin.json", import.meta.url), "utf8")) as { version: string }).version;
const coding = "coding-skills:fix-a-bug", general = "general-skills:choose-a-way-of-working";
const model = "claude-sonnet-4-5";
const version = "2.1.358";

function file(path: string, value: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, value);
}

async function until<T>(read: () => T | undefined, what: string): Promise<T> {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; await sleep(50)) {
    const value = read();
    if (value !== undefined) return value;
  }
  throw new Error(`Timed out: ${what}`);
}

function fixture(provider: MockProvider) {
  const forwarded = {
    ANTHROPIC_AUTH_TOKEN: "mock", ANTHROPIC_BASE_URL: provider.url.replace(/\/v1$/, ""),
    DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1", ENABLE_TOOL_SEARCH: "false",
    CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
  };
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: xdg, COTAL_HOME: cotalHome,
    COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", COTAL_SKIP_ASSIST: "1", ...smokeTelemetryOff, ...forwarded };
  file(join(xdg, "cotal/config.json"), JSON.stringify({ spawn: { env: Object.keys(forwarded) } }));
  file(join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true,
    projects: { [work]: { hasTrustDialogAccepted: true } }, mcpServers: { cotal: { command: "node", args: ["cotal-seat"] } } }));
  file(join(home, ".claude/settings.json"), JSON.stringify({ autoMemoryEnabled: false }));
  file(join(home, ".claude/skills/fix-a-bug/SKILL.md"), `---\nname: fix-a-bug\ndescription: ${personal}\n---\nPersonal proof.\n`);
  file(join(work, ".cotal/agents/default.md"), "---\nname: default\nskills: [general-skills/choose-a-way-of-working]\n---\nSkill proof.\n");
  Object.assign(process.env, { HOME: home, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: xdg });
  const connector = join(repo, "extensions/connector-claude-code");
  const scope = join(extensionsDir(), "node_modules/@cotal-ai");
  mkdirSync(scope, { recursive: true });
  symlinkSync(connector, join(scope, "connector-claude-code"), "dir");
  saveExtensionsManifest({ extensions: [{ pkg: "@cotal-ai/connector-claude-code", spec: connector,
    version: JSON.parse(readFileSync(join(connector, "package.json"), "utf8")).version, commands: [],
    provides: [{ kind: "connector", name: "claude" }, { kind: "connector-setup", name: "claude" }], connectors: [cacheConnector(claudeConnector)] }] });
  const updated = join(root, "coding-next");
  cpSync(join(repo, "packages/workspace/skill-packages/coding-skills"), updated, { recursive: true });
  const manifest = join(updated, "plugin.json");
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: "99.0.0" }));
  rmSync(join(updated, ".claude-plugin"), { recursive: true, force: true });
  file(join(updated, "skills/fix-a-bug/SKILL.md"), `---\nname: fix-a-bug\ndescription: ${second}\n---\nVersion two.\n`);
  addPackage(updated);
  return env;
}

type Mesh = Awaited<ReturnType<typeof openLiveMesh>>;
type Seat = Awaited<ReturnType<Mesh["spawn"]>>;

async function runSeat(mesh: Mesh, mode: string) {
  const seat = await mesh.spawn({ name: mode, agent: "claude", model, cwd: work, launchOptions: { "seat-mode": mode, "permission-mode": "default" } });
  try {
    await until(() => mesh.served(seat)?.turn || undefined, `${mode} serves turns`);
    await proveChanges(mesh, seat, mode);
  } finally { await mesh.despawn(seat); }
}

async function proveReloadBound(env: NodeJS.ProcessEnv) {
  const transport = new ClaudeStructuredTransport("claude", [...structuredArgs(), "--no-session-persistence"], env, () => {}, () => {});
  try {
    const { pid } = await transport.initialize("");
    assert.equal(typeof pid, "number");
    process.kill(pid as number, "SIGSTOP");
    const request = { subtype: "reload_plugins", refuse_if_busy: true };
    await assert.rejects(transport.askSkills(request), /did not answer its control request in time/);
    const stopped = assert.rejects(transport.askSkills(request), /structured stream was stopped/);
    await transport.close();
    await stopped;
    console.log("structured: silent reload timed out and Stop released a pending reload");
  } finally { await transport.close(); }
}

async function proveChanges(mesh: Mesh, seat: Seat, mode: string) {
  const dir = seatSkillsDir(work, seat.lifecycleUid);
  const report = async (revision: number) => {
    const listed = await until(() => {
      const read = readSeatSkillReport(dir);
      return read?.revision === revision && read.state !== "waiting" && read.state !== "unconfirmed" ? read : undefined;
    }, `${mode} skill revision ${revision}`).catch(error => {
      throw new Error(`${error.message}: ${JSON.stringify(readSeatSkillReport(dir))}`);
    });
    assert.equal(listed.state, "listed", JSON.stringify(listed));
    assert.equal(listed.applied, revision);
    assert.ok(listed.skills.some(({ name, from }) => name === "fix-a-bug" && from === "other"), JSON.stringify(listed.skills));
    return listed.skills.filter(({ from }) => from === "managed");
  };
  const send = async (revision: number) => {
    const marker = `SKILL-${mode}-${revision}`;
    const since = raw.length;
    if (mode === "interactive") await mesh.input(seat, `ECHO:${marker}\r`);
    else await mesh.agentCall(seat, "turn", { text: `ECHO:${marker}` });
    const request = await until(() => raw.slice(since).find(body => Array.isArray(body.tools) && body.tools.some(tool => tool.name === "Skill") && JSON.stringify(body.messages).includes(`ECHO:${marker}`)), `${marker} model request`);
    await until(() => mesh.presence(seat)?.status === "idle" || undefined, `${marker} completed`);
    return request;
  };
  const added = pinSkillReferences([`coding-skills@${shipped}/fix-a-bug`]);
  assert.deepEqual((await report(1)).map(({ name }) => name), ["choose-a-way-of-working"]);
  const offer = (body: Readonly<Record<string, unknown>>) => {
    assert.ok(Array.isArray(body.messages));
    // Earlier rounds keep their reminders as conversation history. The last user row is this turn.
    return JSON.stringify([body.system, body.tools, body.messages.at(-1)]);
  };
  assert.ok(offer(await send(1)).includes(general));
  assert.ok(changeSeatSkills(dir, 1, { add: added }).ok);
  assert.ok((await report(2)).some(({ name }) => name === "fix-a-bug"));
  assert.ok(offer(await send(2)).includes(coding));
  assert.ok(changeSeatSkills(dir, 2, { add: pinSkillReferences(["coding-skills@99.0.0/fix-a-bug"]) }).ok);
  assert.ok((await report(3)).some(({ path }) => path && readFileSync(path, "utf8").includes(second)));
  assert.ok(offer(await send(3)).includes(second));
  assert.ok(changeSeatSkills(dir, 3, { remove: [{ package: "coding-skills" }] }).ok);
  assert.deepEqual((await report(4)).map(({ name }) => name), ["choose-a-way-of-working"]);
  const afterwards = await send(4);
  assert.ok(!offer(afterwards).includes(coding));
  assert.ok(JSON.stringify(afterwards).includes(personal));
  await until(() => raw.slice(raw.indexOf(afterwards) + 1).find(body => /Unknown skill: coding-skills:fix-a-bug/i.test(JSON.stringify(body.messages))), `${mode} refused to open the removed skill`);
  console.log(`${mode}: add, new version and switch off confirmed; personal skill kept`);
}

const raw: Readonly<Record<string, unknown>>[] = [];
const provider = await startMockProvider([model], request => {
  if (!request.toolResult && /ECHO:SKILL-(structured|interactive)-4/.test(request.last) && request.tools.includes("Skill")) {
    return { name: "Skill", args: JSON.stringify({ skill: coding }) };
  }
  return undefined;
}, body => { raw.push(body); });
try {
  const env = fixture(provider);
  assert.match(execFileSync("claude", ["--version"], { env, encoding: "utf8" }), new RegExp(`^${version.replaceAll(".", "\\.")} `));
  process.chdir(work);
  await proveReloadBound(env);
  const run = (...args: string[]) => execFileSync(process.execPath, [join(repo, "bin/dist/cotal.js"), ...args], { cwd: work, env, encoding: "utf8", timeout: 45_000 });
  const anchor = recordSmokeSandbox({ root: work, cotalHome, xdgConfigHome: xdg });
  const server = `nats://127.0.0.1:${await freePort()}`;
  const space = `skills${process.pid}`;
  const down = () => {
    assertSmokeSandboxDown(anchor, ["down", "--yes"], { cwd: work, env });
    run("down", "--yes");
  };
  const stop = () => {
    try { down(); }
    finally {
      process.chdir(repo);
      rmSync(root, { force: true, recursive: true });
      process.exit(1);
    }
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    run("up", "--detach", "--server", server, "--space", space);
    const mesh = await openLiveMesh({ space, server, log: () => {}, stop: () => {}, startManager: async () => "", recordedManager: async () => undefined });
    try { for (const mode of ["structured", "interactive"]) await runSeat(mesh, mode); }
    finally { await mesh.close(); }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    down();
  }
} finally {
  await provider.close();
  process.chdir(repo);
  rmSync(root, { force: true, recursive: true });
}
