import assert from "node:assert/strict";
/** Prove skill changes against the real seat and its next requests to a loopback model. */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AGENT_CONTRACTS, AGENT_ENDPOINT, controlCall, CotalEndpoint, isReachable, mintLifecycleUid, type LaunchOpts } from "@cotal-ai/core";
import { type SkillReport } from "@cotal-ai/core/agent-selection";
import { addPackage } from "../../../packages/workspace/src/skill-library.js";
import { changeSeatSkills, pinSkillReferences, prepareSeatSkills, readSeatSkillReport } from "../../../packages/workspace/src/seat-skills.js";
import { awaitBrokerReady, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startMockProvider, type SeenRequest } from "../../../packages/workspace/smoke/live-conformance/mock-provider.js";
import { hermesConnector } from "../../connector-hermes/src/extension.js";
import { piConnector } from "../src/connector.js";

const harness = process.argv[2];
assert(harness === "pi" || harness === "hermes", "choose pi or hermes");
const mode = process.argv[3];
assert(mode === undefined || (harness === "hermes" && ["adopted", "restart-only"].includes(mode)), "unknown proof mode");
const adopted = mode === "adopted";
const connector = harness === "pi" ? piConnector : hermesConnector;
const binary = harness === "pi" ? process.env.COTAL_PI_SKILLS_BIN ?? "pi" : process.env.COTAL_HERMES_SKILLS_UV ?? "uv";
const root = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const home = join(root, "home");
const cwd = join(root, "work");
const temp = join(root, "tmp");
const model = "mock-model";
const space = "skill-proof";
const name = "seat";
const lifecycleUid = mintLifecycleUid();
const first = "hand-over-work";
const added = "fix-a-bug";
const later = "Use the revised skill description fixture.";
const personal = "Use my own handover notes fixture.";
const personaMarker = "VermilionCairnPersona";
const personaFile = join(root, "pi-persona.md");
const noPersonaFile = join(root, "pi-no-persona.md");
const ownerLimit = "Never move the AmberCairnFixture.";
const packageRoot = resolve("packages/workspace/skill-packages");
const shipped = (pkg: string, name: string) => join(packageRoot, pkg, "skills", name, "SKILL.md");
const original = /^description: "(.+)"$/m.exec(readFileSync(shipped("coding-skills", added), "utf8"))![1]!;
const originalMarker = original.slice(0, 45);
const writeSkill = (dir: string, name: string, description: string) => {
  const file = join(dir, name, "SKILL.md");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `---\nname: ${name}\ndescription: "${description}"\n---\n\nProof fixture.\n`);
  return file;
};

mkdirSync(cwd);
mkdirSync(home);
mkdirSync(temp);
if (harness === "pi") {
  writeFileSync(personaFile, `---\nname: ${name}\n---\n${personaMarker}\n`);
  writeFileSync(noPersonaFile, `---\nname: ${name}\n---\n`);
}
process.env.HOME = home;
process.env.TMPDIR = temp;
process.env.COTAL_HOME = join(root, "cotal");
process.env.PI_CODING_AGENT_DIR = join(home, ".pi", "agent");
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(root, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, root);
const owner = new CotalEndpoint({ space, servers, card: { name: "sender", id: "sender", kind: "agent" }, channels: [] });
owner.on("error", () => {});
owner.on("message", (_message, delivery) => { delivery.ack(); });
const piPrompts = new Map<string, string>();
const provider = await startMockProvider([model], undefined, harness === "pi" ? (body) => {
  const messages = body.messages as { role: string; content: string }[] | undefined;
  const systems = messages?.filter(message => message.role === "system").map(message => message.content).join("\n") ?? "";
  const user = messages?.findLast(message => message.role === "user");
  const label = user && /ECHO:([\w-]+)/.exec(JSON.stringify(user.content))?.[1];
  if (label) piPrompts.set(label, systems);
} : undefined);
const children: ChildProcess[] = [];
const artifacts: string[] = [];
let output = "";
let profileLog: string | undefined;

function prepare() {
  const revised = join(root, "coding-skills");
  const manifest = JSON.parse(readFileSync(join(packageRoot, "coding-skills", "plugin.json"), "utf8"));
  writeSkill(join(revised, "skills"), added, later);
  writeFileSync(join(revised, "plugin.json"), JSON.stringify({ ...manifest, version: "99.0.0" }));
  addPackage(revised);
  const result = prepareSeatSkills({ workspaceRoot: root, lifecycleUid, agent: name, space, choice: { skills: [`general-skills/${first}`] } });
  assert(result.dir);
  return { dir: result.dir, view: result.view };
}

const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;

function launch(skills: LaunchOpts["skills"], opts: Partial<LaunchOpts> = {}) {
  const spec = connector.buildLaunch({
    // A signed-in Pi seat has no id of its own.
    space, name, ...(harness === "pi" ? {} : { id: name }), lifecycleUid, servers, workspaceRoot: root, cwd, events: false, skills,
    model: harness === "pi" ? `local/${model}` : model,
    ...(harness === "pi" ? { configPath: personaFile } : {}),
    resolvedBinaries: harness === "pi" ? { pi: binary } : { uv: binary }, ...opts,
  });
  artifacts.push(...(spec.artifacts ?? []));
  const profile = spec.resumeRecordPath ? dirname(spec.resumeRecordPath) : spec.env?.COTAL_HERMES_SEAT_HOME;
  if (profile) profileLog = join(profile, "logs", "errors.log");
  const env = { ...spec.env, HOME: home, COTAL_HOME: process.env.COTAL_HOME, PATH: process.env.PATH,
    TMPDIR: temp, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, TERM: "xterm-256color", PI_SKIP_VERSION_CHECK: "1",
    UV_OFFLINE: process.env.UV_OFFLINE, UV_CACHE_DIR: process.env.UV_CACHE_DIR,
    HTTPS_PROXY: "http://127.0.0.1:1", HTTP_PROXY: "http://127.0.0.1:1", ALL_PROXY: "http://127.0.0.1:1",
    NO_PROXY: "127.0.0.1,localhost",
    HERMES_INFERENCE_PROVIDER: "custom", CUSTOM_BASE_URL: provider.url, CUSTOM_API_KEY: "fixture" };
  const args = [spec.command, ...spec.args];
  const child = harness === "pi"
    ? spawn("script", ["-qfec", `stty cols 120 rows 36; exec ${args.map(quote).join(" ")}`, "/dev/null"], { cwd, env, stdio: "pipe" })
    : spawn(spec.command, spec.args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  const capture = (value: Buffer) => { output = (output + value.toString()).slice(-40_000); };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  assert(spec.control);
  const control = spec.control;
  return { child, spec, call: async (op: string, args: Record<string, unknown> = {}) =>
    JSON.parse(await controlCall(control, { op, ...args }, { timeoutMs: 2000, maxReplyBytes: 2_000_000 })) };
}

async function waitFor<T>(label: string, read: () => T | undefined | Promise<T | undefined>, ms = 25_000): Promise<T> {
  for (const until = Date.now() + ms; Date.now() < until; await sleep(100)) {
    const value = await read();
    if (value !== undefined) return value;
    const child = children.at(-1);
    if (child && (child.exitCode !== null || child.signalCode !== null)) throw new Error(`seat exited before ${label}`);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function send(label: string): Promise<SeenRequest> {
  if (harness === "pi" || process.env.SKILLS_BASELINE) await owner.unicast(presence()!.card.id, `ECHO:${label}`);
  else {
    const runtimeId = presence()?.runtime?.id;
    assert(runtimeId);
    const reply = await owner.callPrincipal({ endpoint: AGENT_ENDPOINT,
      principal: { owner: "local", actor: name, uid: lifecycleUid, runtimeId },
      authority: "owner", command: "turn", args: { text: `ECHO:${label}` }, contract: AGENT_CONTRACTS.turn!, deadlineMs: 5000 });
    assert(reply.ok, JSON.stringify(reply));
  }
  return waitFor(label, () => provider.requests().find((r) => r.last.includes(`ECHO:${label}`)));
}

async function terminalTurn(seat: ReturnType<typeof launch>, label: string) {
  seat.child.stdin!.write(`ECHO:${label}\r`);
  return waitFor(label, () => provider.requests().find((r) => r.last.includes(`ECHO:${label}`)));
}

const presence = () => owner.getRoster().find((row) => row.card.name === name && row.status !== "offline");

async function stop(seat: ReturnType<typeof launch>) {
  if (harness === "pi") {
    assert.equal((await seat.call("shutdown")).ok, true);
    await waitFor("Pi process exit", () => seat.child.exitCode !== null ? true : undefined);
  } else {
    await killAndAwaitExit(seat.child);
  }
}

async function hermesFork(): Promise<Partial<LaunchOpts>> {
  const seed = launch(undefined, { name: "seed", id: "seed", lifecycleUid: mintLifecycleUid(), prompt: "ECHO:seed" });
  const proof = await waitFor("Hermes seed transcript", async () => {
    const reply = await seed.call("fork-source", { directory: cwd }).catch(() => undefined);
    return reply?.ok ? reply : undefined;
  }, 60_000);
  const captured = await seed.call("fork-source", { directory: cwd, revision: proof.revision });
  assert(captured.ok);
  await stop(seed);
  return { resume: proof.sessionId, resumeFromHandle: true,
    resumeSource: { cwd, store: `live:${proof.runtimeId}`, revision: proof.revision, snapshot: Buffer.from(captured.snapshot, "base64") } };
}

function offer(request: SeenRequest, expected: string[], absent: string[] = []) {
  for (const text of expected) {
    if (request.text.includes(text)) continue;
    const lines = request.text.split("\n").filter((line) => line.includes(added) || line.includes(first));
    assert.fail(`${request.last}: missing ${text}; skill lines: ${lines.join(" | ")}`);
  }
  for (const text of absent) assert(!request.text.includes(text), `${request.last}: still offers ${text}`);
}

function offerHistory(request: SeenRequest, labels: string[]) {
  for (const label of labels) assert(request.text.includes(`ECHO:${label}`), `conversation lost ${label}`);
}

function checkPiPersona(label: string, expected = true) {
  const system = piPrompts.get(label);
  assert(system, `${label}: Pi sent a system prompt to the model`);
  const briefingAt = system.indexOf('You are connected to the Cotal mesh as');
  const limitAt = system.indexOf(ownerLimit);
  assert(briefingAt >= 0 && limitAt > briefingAt, `${label}: Cotal briefing precedes the owner's limit`);
  assert.equal(system.split(personaMarker).length - 1, expected ? 1 : 0, `${label}: system persona count`);
  if (expected) assert(system.indexOf(personaMarker) < briefingAt, `${label}: persona precedes Cotal briefing`);
  else assert(!/^\s*(?:#+\s*)?persona\s*:?\s*$/im.test(system), `${label}: no empty persona heading`);
}

function fromSkill(report: SkillReport, skill: string, from: "managed" | "other") {
  return report.skills.find((entry) => entry.name === skill && entry.from === from);
}

async function listed(dir: string, revision: number, state: SkillReport["state"] = "listed") {
  return waitFor(`${state} for revision ${revision}`, () => {
    const report = readSeatSkillReport(dir);
    return report?.revision === revision && report.state === state ? report : undefined;
  }, 8_000);
}

function add(dir: string, version: string) {
  const change = changeSeatSkills(dir, undefined, { add: pinSkillReferences([`coding-skills@${version}/${added}`]) });
  assert(change.ok);
  return change.stored.selection.revision;
}

type RunningSeat = ReturnType<typeof launch>;
type PreparedSkills = ReturnType<typeof prepare>;

async function proveRestartNeeded(skills: PreparedSkills, initial: SeenRequest, request: SeenRequest, revision: number) {
  const visible = initial.text.includes(first) ? [first] : [];
  offer(request, visible, [added]);
  const report = await listed(skills.dir, revision, "needs-restart");
  assert.equal(report.applied, skills.view.revision);
  assert(!existsSync(join(skills.dir, "links", added)));
  const next = add(skills.dir, "99.0.0");
  await listed(skills.dir, next, "needs-restart");
  offer(await send("after-version"), visible, [added, later]);
  const gone = changeSeatSkills(skills.dir, next, { remove: [{ package: "general-skills" }] });
  assert(gone.ok);
  const refused = await listed(skills.dir, gone.stored.selection.revision, "needs-restart");
  offer(await send("after-removal"), visible, [added, later]);
  assert(fromSkill(refused, first, "managed"));
  console.log(`${report.harness}: add, new version and switch off asked for a restart; the conversation kept its original skills`);
}

async function run() {
  if (harness === "pi") {
    const agent = process.env.PI_CODING_AGENT_DIR!;
    mkdirSync(agent, { recursive: true });
    writeFileSync(join(agent, "settings.json"), JSON.stringify({ compaction: { enabled: false } }));
    writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { local: { baseUrl: provider.url, api: "openai-completions",
      apiKey: "fixture", models: [{ id: model, reasoning: false, input: ["text"] }] } } }));
    console.log(`Pi ${execFileSync(binary, ["--version"], { encoding: "utf8" }).trim()}`);
  }
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  await owner.start();
  const skills = prepare();
  if (harness === "pi") {
    assert(changeSeatSkills(skills.dir, skills.view.revision, { limits: [{ text: ownerLimit }] }).ok);
    skills.view = prepareSeatSkills({ workspaceRoot: root, lifecycleUid, agent: name, space, choice: {} }).view;
  }
  if (adopted) return adoptedProfile();
  proofDir = skills.dir;
  const fork = harness === "hermes" && !mode && !process.env.SKILLS_BASELINE ? await hermesFork() : {};
  const seat = launch(skills, harness === "hermes" && mode ? { ...fork, prompt: "ECHO:initial" } : fork);
  const before = await waitFor("seat readiness", () => {
    const row = presence();
    return row?.status === "idle" && (harness === "pi" || !!process.env.SKILLS_BASELINE || row.agentEndpoint?.turn) ? row : undefined;
  }, 60_000);
  const runtimeId = before.runtime?.id;
  assert(runtimeId);
  const initial = harness === "hermes" && mode
    ? await waitFor("launch turn", () => provider.requests().find((r) => r.last.includes("ECHO:initial")), 60_000)
    : await send("initial");
  if (harness === "pi") checkPiPersona("initial");
  const beforeSession = harness === "pi" ? (await seat.call("session")).sessionId : undefined;
  if (harness === "pi") assert.equal(typeof beforeSession, "string");
  if (mode !== "restart-only") offer(initial, [first], [added]);
  else offer(initial, [], [added]);
  if (!process.env.SKILLS_BASELINE) assert(fromSkill(await listed(skills.dir, skills.view.revision), first, "managed"));
  const shippedVersion = JSON.parse(readFileSync(join(packageRoot, "coding-skills", "plugin.json"), "utf8")).version;
  const revision = add(skills.dir, shippedVersion);
  const request = await send("after-add");
  if (harness === "pi") checkPiPersona("after-add");
  offerHistory(request, ["initial"]);
  if (mode === "restart-only") return proveRestartNeeded(skills, initial, request, revision);
  offer(request, [first, added, originalMarker]);
  const report = await listed(skills.dir, revision);
  assert(fromSkill(report, added, "managed"));
  console.log(`${report.harness}: the next request offered the added skill; the program listed it as managed`);
  const { own, switched } = await proveLiveChanges(seat, skills.dir, revision);
  assert.equal(presence()?.runtime?.id, runtimeId);
  if (harness === "pi") assert.equal((await seat.call("session")).sessionId, beforeSession);
  await proveRestart(seat, skills.dir, switched, own, runtimeId);
  console.log(`${report.harness}: version change waited for a live turn, switch-off and personal skill persisted after restart`);
}

async function proveLiveChanges(seat: RunningSeat, dir: string, revision: number) {
  provider.delayNextReply(4000);
  offer(await send("busy"), [first, added, originalMarker], [later]);
  const next = add(dir, "99.0.0");
  const waiting = await listed(dir, next, "waiting");
  assert.equal(waiting.applied, revision);
  const link = join(dir, "links", added);
  assert.equal(readlinkSync(link).includes("99.0.0-"), false);
  const revised = await send("after-version");
  if (harness === "pi") checkPiPersona("after-version");
  offer(revised, [first, added, later], [originalMarker]);
  assert(revised.text.split("\n").some((line) => line.trim() === "busy"), "the slow turn replied before the revised skill was offered");
  const updated = await listed(dir, next);
  const updatedPath = fromSkill(updated, added, "managed")?.path;
  assert(updatedPath);
  assert(readFileSync(updatedPath, "utf8").includes(later));
  assert(readlinkSync(link).includes("99.0.0-"));
  const gone = changeSeatSkills(dir, next, { remove: [{ package: "coding-skills" }] });
  assert(gone.ok);
  offer(await send("after-removal"), [first], [added, later]);
  const removed = await listed(dir, gone.stored.selection.revision);
  assert(!removed.skills.some((s) => s.name === added));
  assert(!existsSync(join(link, "SKILL.md")));
  const personalRoot = harness === "pi" ? process.env.PI_CODING_AGENT_DIR!
    : dirname(seat.spec.resumeRecordPath!);
  const own = writeSkill(join(personalRoot, "skills"), first, personal);
  const switched = changeSeatSkills(dir, undefined, { remove: [{ package: "general-skills" }] });
  assert(switched.ok);
  offer(await (harness === "pi" ? terminalTurn(seat, "after-collision") : send("after-collision")), [first, personal]);
  const collision = await listed(dir, switched.stored.selection.revision);
  assert.deepEqual(collision.skills.filter((s) => s.name === first), [{ name: first, path: own, from: "other" }]);
  assert(existsSync(own));
  assert(readFileSync(own, "utf8").includes(personal));
  return { own, switched: switched.stored.selection.revision };
}

async function proveRestart(seat: RunningSeat, dir: string, revision: number, own: string, runtimeId: string) {
  const restart = harness === "pi"
    ? { reopenSession: (await waitFor("saved Pi session", async () => {
      const state = await seat.call("quiesce");
      return state.ok && state.sessionFile ? state : undefined;
    })).sessionFile as string }
    : { resume: seat.spec.resumeRecordSource! };
  assert(restart.reopenSession || restart.resume);
  const sessionId = harness === "pi"
    ? (await seat.call("session")).sessionId
    : (await waitFor("saved Hermes session", async () => {
      const state = await seat.call("fork-source", { directory: cwd }).catch(() => undefined);
      return state?.ok ? state : undefined;
    })).sessionId;
  assert.equal(typeof sessionId, "string");
  await stop(seat);
  rmSync(join(dir, "report.json"));
  const reopened = launch(prepareSeatSkills({ workspaceRoot: root, lifecycleUid, agent: name, space, choice: {} }), restart);
  await waitFor("restarted seat", () => {
    const row = presence();
    return row?.status === "idle" && row.runtime?.id !== runtimeId && (harness === "pi" || row.agentEndpoint?.turn) ? row : undefined;
  }, 60_000);
  const resumed = await (harness === "pi" ? terminalTurn(reopened, "after-restart") : send("after-restart"));
  if (harness === "pi") checkPiPersona("after-restart");
  offer(resumed, [first, personal], [added, later]);
  offerHistory(resumed, ["initial", "after-collision"]);
  const retained = harness === "pi" ? await reopened.call("session") : await waitFor("reopened Hermes session", async () => {
    const state = await reopened.call("fork-source", { directory: cwd }).catch(() => undefined);
    return state?.ok ? state : undefined;
  });
  assert.equal(retained.sessionId, sessionId);
  const resumedList = await listed(dir, revision);
  assert.equal(fromSkill(resumedList, first, "other")?.path, own);
  assert(!resumedList.skills.some((entry) => entry.name === added));
  if (harness === "pi") {
    const saved = await reopened.call("quiesce");
    assert(saved.ok && saved.sessionFile);
    await stop(reopened);
    const reopenedSkills = prepareSeatSkills({ workspaceRoot: root, lifecycleUid, agent: name, space, choice: {} });
    const previousRuntime = presence()?.runtime?.id;
    const forked = launch(reopenedSkills, { resume: saved.sessionFile });
    const forkedRuntime = await waitFor("forked Pi", () => {
      const row = presence();
      return row?.status === "idle" && row.runtime?.id !== previousRuntime ? row.runtime?.id : undefined;
    });
    await send("after-resume");
    checkPiPersona("after-resume");
    await stop(forked);
    const empty = launch(reopenedSkills, { configPath: noPersonaFile });
    assert.equal(empty.spec.env?.COTAL_PI_PERSONA_FILE, undefined, "an empty body creates no persona artifact");
    await waitFor("Pi without persona", () => {
      const row = presence();
      return row?.status === "idle" && row.runtime?.id !== forkedRuntime ? true : undefined;
    });
    await send("no-persona");
    checkPiPersona("no-persona", false);
    console.log("Pi model received persona before Cotal and owner guidance, once after reload, reopen and resume, and none for an empty body");
  }
}

async function adoptedProfile() {
  assert.equal(harness, "hermes");
  const profile = join(temp, "adopted", "profiles", "mine");
  const own = writeSkill(join(profile, "skills"), first, personal);
  const config = `plugins:\n  enabled: [cotal]\ngateway:\n  platforms:\n    cotal:\n      enabled: true\nmodel:\n  default: ${model}\n  provider: custom\n  base_url: ${provider.url}\n`;
  writeFileSync(join(profile, "config.yaml"), config);
  process.env.COTAL_HERMES_ADOPT_HOME = profile;
  const skills = prepareSeatSkills({ workspaceRoot: join(root, "adopted-store"), lifecycleUid, agent: name, space, choice: {} });
  assert(skills.dir);
  const dir = skills.dir;
  proofDir = dir;
  launch(skills, { prompt: "ECHO:adopted", model: undefined });
  const start = await waitFor("adopted request", () => provider.requests().find((r) => r.last.includes("ECHO:adopted")), 60_000);
  offer(start, [first, personal], [added]);
  await waitFor("adopted turn endpoint", () => presence()?.agentEndpoint?.turn ? true : undefined);
  const initial = await listed(dir, skills.view.revision);
  assert.equal(fromSkill(initial, first, "other")?.path, own);
  const before = readFileSync(join(profile, "config.yaml"), "utf8");
  const revision = add(dir, "99.0.0");
  const report = await listed(dir, revision, "failed");
  assert.match(report.reason ?? "", /manages its own skills/);
  const second = await send("adopted-after-change");
  offer(second, [first, personal], [added, later]);
  offerHistory(second, ["adopted"]);
  assert.equal(readFileSync(join(profile, "config.yaml"), "utf8"), before);
  assert.equal(readFileSync(own, "utf8").includes(personal), true);
  console.log(`${report.harness}: a package change was refused; the recorded request offered the profile's own skill`);
}

let proofDir: string | undefined;
try {
  await run();
} catch (error) {
  if (proofDir) console.error("Last report:", readSeatSkillReport(proofDir));
  if (profileLog && existsSync(profileLog)) console.error(readFileSync(profileLog, "utf8").slice(-5000));
  console.error("Recorded prompts:", provider.requests().map((r) => r.last.slice(-210)));
  console.error(output.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g, "").replace(/─+/g, "").slice(-5000));
  throw error;
} finally {
  try {
    for (const child of children) {
      if (harness === "pi" && child.exitCode === null && child.signalCode === null) child.stdin?.write("\x04");
      await killAndAwaitExit(child);
    }
  } finally {
    await Promise.all([owner.stop(), provider.close(), killAndAwaitExit(broker)]);
    releaseBroker();
    for (const artifact of artifacts) rmSync(artifact, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}
