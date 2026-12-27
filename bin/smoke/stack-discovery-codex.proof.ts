import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { clientExchange, CotalEndpoint, isReachable, mintLifecycleUid, type ControlEndpoint, type LaunchOpts } from "@cotal-ai/core";
import { addPackage, changeSeatSkills, pinSkillReferences, prepareSeatSkills, readSeatSkillReport } from "@cotal-ai/workspace";
import type { SkillReport, SkillReportState } from "@cotal-ai/core/agent-selection";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { codexConnector } from "../../extensions/connector-codex/src/extension.js";
import { jcodeConnector } from "../../extensions/connector-jcode/src/extension.js";
import { startMockProvider, type SeenRequest } from "../../packages/workspace/smoke/live-conformance/mock-provider.js";

const harness = process.argv[2] ?? "codex";
assert(harness === "codex" || harness === "jcode");
const binary = harness === "codex" ? process.env.CODEX_PROOF_BIN || "codex" : process.env.JCODE_PROOF_BIN || "jcode";
const root = realpathSync(mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN)));
const home = join(root, "home");
const cwd = join(root, "work");
const space = `skills-${harness}`;
const name = "seat";
const lifecycleUid = mintLifecycleUid();
const model = "gpt-6.2-sol";
const added = "fix-a-bug";
const shipped = (JSON.parse(readFileSync(new URL("../../packages/workspace/skill-packages/coding-skills/plugin.json", import.meta.url), "utf8")) as { version: string }).version;
const sameName = "refactor";
const retained = "hand-over-work";
const newer = "Bumblebee fixture version two.";
const personal = "Personal fixture skill.";
const original = "Fix a defect: reproduce it";
let releaseTurn!: () => void;
const heldTurn = new Promise<void>((resolve) => { releaseTurn = resolve; });
const artifacts: string[] = [];
let child: ChildProcess | undefined;
let statePath: string | undefined;
let output = "";

function save(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function installNewer(): void {
  const folder = join(root, "package-v2");
  save(join(folder, "plugin.json"), JSON.stringify({
    $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    name: "coding-skills", version: "2.0.0", description: "Fixture package.",
  }));
  save(join(folder, "skills", added, "SKILL.md"), `---\nname: ${added}\ndescription: ${newer}\n---\n\nFixture.\n`);
  save(join(folder, "skills", sameName, "SKILL.md"), `---\nname: ${sameName}\ndescription: Managed fixture skill.\n---\n\nFixture.\n`);
  addPackage(folder);
}

async function until<T>(label: string, read: () => T | undefined | Promise<T | undefined>, ms = 30_000): Promise<T> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(100)) {
    if (child && child.exitCode !== null) throw new Error(`seat exited ${child.exitCode} while waiting for ${label}\n${output}`);
    const result = await read();
    if (result !== undefined) return result;
  }
  throw new Error(`timed out waiting for ${label}\n${output}`);
}

function exchange(control: ControlEndpoint, frame: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connect(control.path);
    socket.setTimeout(3000, () => socket.destroy(new Error(`control ${String(frame.op)} timed out`)));
    socket.on("error", reject);
    socket.on("connect", () => clientExchange(socket, control, frame, (result) => {
      socket.destroy();
      if (!result.ok) reject(new Error(result.reason));
      else resolve(JSON.parse(result.reply));
    }, { maxReplyBytes: 4096 }));
  });
}

function launch(opts: LaunchOpts, url: string): ControlEndpoint {
  const connector = harness === "codex" ? codexConnector : jcodeConnector;
  const spec = connector.buildLaunch({ ...opts, resolvedBinaries: { [harness]: binary } });
  assert(spec.control);
  statePath = spec.sessionStatePath;
  artifacts.push(...(spec.artifacts ?? []));
  const env = { ...spec.env, HOME: home, COTAL_HOME: process.env.COTAL_HOME,
    PATH: [dirname(process.execPath), process.env.PATH].join(delimiter), DO_NOT_TRACK: "1",
    ...(harness === "codex" ? {
      COTAL_CODEX_TUI: "0", COTAL_MODEL: model,
      COTAL_CODEX_CONFIG: JSON.stringify({ model_provider: '"mock"', "model_providers.mock": `{ name = "mock", base_url = "${url}", wire_api = "responses", supports_websockets = false }` }),
    } : { COTAL_JCODE_TUI: "0" }),
  };
  output = "";
  child = spawn(spec.command, spec.args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", (data) => { output += data; });
  child.stderr?.on("data", (data) => { output += data; });
  return spec.control;
}

function offer(request: SeenRequest, skill: string): string | undefined {
  if (harness === "jcode") {
    const catalog = request.text.split("# Available Skills\n")[1]?.split(/\n(?:#|New skills were installed)/)[0];
    return catalog?.split("\n").find((line) => line.startsWith(`- \`/${skill} `))?.split(" - ").slice(1).join(" - ");
  }
  const catalog = [...request.text.matchAll(/<skills_instructions>([\s\S]*?)<\/skills_instructions>/g)].at(-1)?.[1];
  const file = catalog?.split("\n").find((line) => line.startsWith(`- ${skill}: (file: `));
  const locator = file && /\(file: ([^/]+)\/(.+)\)$/.exec(file);
  if (!locator) return undefined;
  const [, alias, path] = locator;
  const folder = catalog?.split("\n").find((line) => line.startsWith(`- \`${alias}\` = `))?.split("`")[3];
  assert(folder && path, `invalid catalog entry: ${file}`);
  return realpathSync(join(folder, path));
}

process.env.HOME = home;
process.env.COTAL_HOME = join(root, "mesh-home");
mkdirSync(cwd);
mkdirSync(home);
const personalFile = join(harness === "codex" ? home : cwd, ".agents", "skills", sameName, "SKILL.md");
const personalFileText = `---\nname: ${sameName}\ndescription: ${personal}\n---\n\nPersonal fixture.\n`;
console.log(execFileSync(binary, ["--version"], { encoding: "utf8", timeout: 10_000 }).trim());

const provider = await startMockProvider([model], async (request) => {
  if (request.last.includes("ECHO:held-skill-turn")) await heldTurn;
  return undefined;
});
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(root, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, root);
const sender = new CotalEndpoint({ space, servers, card: { name: "sender", id: "sender", kind: "agent" }, channels: [] });
sender.on("error", () => {});

const base = { space, name, id: name, workspaceRoot: root, lifecycleUid, cwd, servers, events: false, model } satisfies LaunchOpts;
const selection = { workspaceRoot: root, lifecycleUid, agent: name, space, choice: { skills: [`general-skills/${retained}`] } };
const start = (extra: Partial<LaunchOpts> = {}) => launch({ ...base, ...extra, skills: prepareSeatSkills(selection) }, provider.url);
const idle = (control: ControlEndpoint) => until("idle conversation", async () => {
  const reply = await exchange(control, { op: "fork-source", directory: cwd }).catch(() => undefined);
  return reply?.ok === true && typeof reply.sessionId === "string" ? reply.sessionId : undefined;
}, 90_000);

async function requestFor(token: string, dispatch: () => Promise<unknown>): Promise<SeenRequest> {
  const since = provider.requests().length;
  await dispatch();
  return until(token, () => provider.requests().slice(since).find((r) => r.last.includes(`ECHO:${token}`)));
}

async function turn(token: string): Promise<SeenRequest> {
  return requestFor(token, () => sender.unicast(`local.${name}`, `ECHO:${token}`));
}

try {
  if (harness === "jcode") save(join(home, ".jcode", "config.toml"), [
    "[provider]", 'default_provider = "mock"', `default_model = "${model}"`, "",
    "[providers.mock]", 'type = "openai-compatible"', `base_url = "${provider.url}"`, 'auth = "none"', `default_model = "${model}"`, "requires_api_key = false", "",
    "[[providers.mock.models]]", `id = "${model}"`, "",
  ].join("\n"));
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  await sender.start();
  await prove();
  console.log(`${harness}: skill changes and exact continuation passed`);
} finally {
  releaseTurn();
  if (child) await killAndAwaitExit(child);
  await sender.stop().catch(() => {});
  await provider.close();
  await killAndAwaitExit(broker);
  releaseBroker();
  for (const dir of artifacts) rmSync(dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}

function update(dir: string, change: Parameters<typeof changeSeatSkills>[2]): number {
  const result = changeSeatSkills(dir, undefined, change);
  assert(result.ok, JSON.stringify(result));
  return result.stored.selection.revision;
}

function report(dir: string, revision: number, state: SkillReportState): Promise<SkillReport> {
  return until(`revision ${revision} ${state}`, () => {
    const current = readSeatSkillReport(dir);
    if (current?.revision !== revision) return;
    if (current.state === state) return current;
    assert(!["failed", "needs-restart"].includes(current.state), JSON.stringify(current));
  }, 8_000);
}

async function restart(control: ControlEndpoint, sessionId: string, token: string) {
  let continueSession: string | undefined;
  if (harness === "codex") {
    assert(statePath);
    continueSession = JSON.parse(readFileSync(statePath, "utf8")).sessionId;
    assert.equal(continueSession, sessionId);
  }
  assert.equal((await exchange(control, { op: "shutdown" })).ok, true);
  await killAndAwaitExit(child!);
  // Jcode finds the saved conversation in the agent's own home by itself.
  const continued = start({ ...(continueSession && { continueSession }), prompt: `ECHO:${token}` });
  const request = await until(token, () => provider.requests().find((r) => r.last.includes(`ECHO:${token}`)), 90_000);
  assert(request.text.includes("ECHO:first-skill-turn"), "previous conversation history is missing");
  assert.equal(await idle(continued), sessionId);
  return { control: continued, request };
}

function assertManaged(request: SeenRequest, listed: SkillReport, version: string, description: string) {
  const skill = listed.skills.find((s) => s.name === added && s.from === "managed");
  assert(skill?.path && realpathSync(skill.path).includes(`/${version}-`), JSON.stringify(skill));
  if (harness === "codex") {
    assert.equal(offer(request, added), realpathSync(skill.path));
    assert(readFileSync(realpathSync(skill.path), "utf8").includes(description));
  } else {
    assert(request.text.split("\n").some((line) => line.startsWith(`- \`/${added} `) && line.includes(description)));
  }
}

async function prove(): Promise<void> {
  const dir = prepareSeatSkills(selection).dir!;
  let control = start({ prompt: "ECHO:first-skill-turn" });
  const first = await until("first turn", () => provider.requests().find((r) => r.last.includes("ECHO:first-skill-turn")), 90_000);
  assert(offer(first, retained) && !offer(first, added));
  const sessionId = await idle(control);
  const resumed = await restart(control, sessionId, "before-live-changes");
  assert(offer(resumed.request, retained) && !offer(resumed.request, added));
  control = resumed.control;
  const addedRevision = update(dir, { add: pinSkillReferences([`coding-skills@${shipped}/${added}`]) });
  const justAdded = await turn("added-skill-turn");
  assert(offer(justAdded, retained));
  assertManaged(justAdded, await report(dir, addedRevision, "listed"), shipped, original);
  assert.equal(await idle(control), sessionId);
  console.log("add: listed as managed and offered on the next turn");

  const liveRevision = harness === "jcode" ? await proveWaitingAdd(dir, control, sessionId, addedRevision) : addedRevision;
  control = await proveReplacement(dir, control, sessionId, liveRevision);
  await proveRemoval(dir, control, sessionId);
}

async function proveWaitingAdd(dir: string, control: ControlEndpoint, sessionId: string, oldRevision: number): Promise<number> {
  const extra = "review-independently";
  const held = await turn("held-skill-turn");
  assert(!held.text.includes(`/${extra} `));
  const revision = update(dir, { add: pinSkillReferences([`general-skills/${retained}`, `general-skills/${extra}`]) });
  assert.equal((await report(dir, revision, "waiting")).applied, oldRevision);
  assert.equal((await exchange(control, { op: "fork-source", directory: cwd })).ok, false);
  releaseTurn();
  assert.equal(await idle(control), sessionId);
  const next = await turn("added-after-wait");
  assert(next.text.includes(`/${extra} `) && next.text.includes("held-skill-turn"));
  assert((await report(dir, revision, "listed")).skills.some((s) => s.name === extra && s.from === "managed"));
  assert.equal(await idle(control), sessionId);
  console.log("second addition: waiting during the turn, then listed and offered on the next turn");
  return revision;
}

async function holdReplacement(dir: string, control: ControlEndpoint, sessionId: string, oldRevision: number): Promise<number> {
  const held = await turn("held-skill-turn");
  const old = await report(dir, oldRevision, "listed");
  assertManaged(held, old, shipped, original);
  installNewer();
  const revision = update(dir, { add: pinSkillReferences([`coding-skills@2.0.0/${added}`]) });
  const waiting = await report(dir, revision, "waiting");
  assert.equal(waiting.applied, oldRevision);
  assertManaged(held, waiting, shipped, original);
  assert.equal((await exchange(control, { op: "fork-source", directory: cwd })).ok, false);
  releaseTurn();
  assert.equal(await idle(control), sessionId);
  return revision;
}

async function proveReplacement(dir: string, control: ControlEndpoint, sessionId: string, oldRevision: number): Promise<ControlEndpoint> {
  let revision: number;
  if (harness === "codex") revision = await holdReplacement(dir, control, sessionId, oldRevision);
  else {
    installNewer();
    revision = update(dir, { add: pinSkillReferences([`coding-skills@2.0.0/${added}`]) });
  }
  const next = await turn("updated-skill-turn");
  assert(next.text.includes("held-skill-turn"), "the held turn did not finish in the conversation");
  assert.equal(await idle(control), sessionId);
  if (harness === "jcode") {
    const pending = await report(dir, revision, "needs-restart");
    assert.equal(pending.applied, oldRevision);
    assertManaged(next, pending, shipped, original);
    assert(!next.text.includes(newer));
    const resumed = await restart(control, sessionId, "version-after-restart");
    assert.equal(offer(resumed.request, added), newer);
    assertManaged(resumed.request, await report(dir, revision, "listed"), "2.0.0", newer);
    console.log("new version: needs-restart; reopened conversation offers version two");
    return resumed.control;
  }
  assertManaged(next, await report(dir, revision, "listed"), "2.0.0", newer);
  console.log("new version: waiting during the turn, then the current offer opens version two");
  return control;
}

async function proveRemoval(dir: string, control: ControlEndpoint, sessionId: string): Promise<void> {
  const withSameName = update(dir, { add: pinSkillReferences([`coding-skills@2.0.0/${added}`, `coding-skills@2.0.0/${sameName}`]) });
  const before = await turn("same-name-skill-turn");
  assert(before.text.split("\n").some((line) => line.startsWith(harness === "codex" ? `- ${sameName}:` : `- \`/${sameName} `)));
  assert((await report(dir, withSameName, "listed")).skills.some((s) => s.name === sameName && s.from === "managed"));
  assert.equal(await idle(control), sessionId);
  save(personalFile, personalFileText);
  const revision = update(dir, { remove: [{ package: "coding-skills" }] });
  const removed = await turn("removed-skill-turn");
  assert.equal(await idle(control), sessionId);
  if (harness === "jcode") {
    assert.equal(offer(removed, added), newer);
    const pending = await report(dir, revision, "needs-restart");
    assert(pending.skills.some((s) => s.name === added && s.from === "managed"));
    const resumed = await restart(control, sessionId, "removal-after-restart");
    assert(!offer(resumed.request, added));
    assert(!(await report(dir, revision, "listed")).skills.some((s) => s.name === added));
    control = resumed.control;
  } else {
    assert(!offer(removed, added));
    assert(!(await report(dir, revision, "listed")).skills.some((s) => s.name === added));
    assert.equal(offer(removed, sameName), personalFile);
  }
  const resumed = await restart(control, sessionId, "personal-after-restart");
  assert.equal(offer(resumed.request, sameName), harness === "codex" ? personalFile : personal);
  const remaining = (await report(dir, revision, "listed")).skills.filter((s) => s.name === sameName);
  assert.deepEqual(remaining, [{ name: sameName, path: personalFile, from: "other" }]);
  assert.equal(readFileSync(personalFile, "utf8"), personalFileText);
  assert.equal((await exchange(resumed.control, { op: "shutdown" })).ok, true);
  console.log(`switch off: managed offer gone ${harness === "codex" ? "live" : "after restart"}; personal copy listed as other`);
}
