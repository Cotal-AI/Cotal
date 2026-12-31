/** Real OpenCode skill and shared-host proof. Supply OPENCODE2_BIN and, for the full run,
 * OPENCODE1_BIN. `--shared-only` uses the shipped Manager host and seat shim. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { CotalEndpoint, discardLaunchArtifacts, isReachable, mintLifecycleUid, seedChannelRegistry, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import { skillsEnv } from "@cotal-ai/connector-core";
import type { SkillReport, SkillReportState } from "@cotal-ai/core/agent-selection";
import { awaitBrokerReady, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { addPackage, storedPackageDir } from "../../../packages/workspace/src/skill-library.js";
import { changeSeatSkills, pinSkillReferences, prepareSeatSkills, readSeatSkillReport } from "../../../packages/workspace/src/seat-skills.js";
import type * as Connector from "../src/extension.js";
import { privateOpenCodeApi } from "../src/opencode2-http.js";
import { activeSessionsOf, sessionStatusIdle } from "../src/native-idle.js";
import { openCode2SkillSync } from "../src/skills.js";
import { skillModel, until } from "./_skill-model.js";

const { opencodeConnector } = await import(new URL("../dist/index.js", import.meta.url).href) as typeof Connector;
const general = "find-out-what-happened";
const coding = "fix-a-bug";
const generalRef = `general-skills/${general}`;
const codingRef = `coding-skills/${coding}`;
const v2Description = "Use the revised coding procedure. SKILL_VERSION_TWO.";
const personalDescription = "Use the personal coding procedure. PERSONAL_SKILL.";
const originalDescription = "Fix a defect: reproduce it where the user sees it";
const space = "opencode-skills-proof";
const pinnedModel = "smoke/echo";
const observe = process.argv.includes("--observe");
const password = "loopback-proof";
const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;

function config(baseURL: string) {
  return {
    enabled_providers: ["smoke"], model: pinnedModel, small_model: pinnedModel,
    provider: { smoke: { npm: "@ai-sdk/openai-compatible", name: "Smoke", options: { baseURL },
      models: { echo: { name: "Echo", tool_call: true, limit: { context: 128_000, output: 4096 } } },
    } },
  };
}

function versionTwo(root: string) {
  const copy = join(root, "coding-skills");
  cpSync(fileURLToPath(new URL("../../../packages/workspace/skill-packages/coding-skills/", import.meta.url)), copy, { recursive: true });
  const manifest = join(copy, "plugin.json");
  const version = "9.0.0";
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version }));
  writeFileSync(join(copy, "skills", coding, "SKILL.md"), markdown(coding, v2Description));
  addPackage(copy);
  return `coding-skills@${version}/${coding}`;
}

function markdown(name: string, description: string) {
  return `---\nname: ${name}\ndescription: "${description}"\n---\n\n${description}\n`;
}

function fixture(root: string, baseURL: string) {
  const cwd = join(root, "project");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "opencode.json"), JSON.stringify(config(baseURL)));
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "", HOME: root, USERPROFILE: root, TMPDIR: root, TMP: root, TEMP: root,
    XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"),
    XDG_STATE_HOME: join(root, "state"), COTAL_HOME: join(root, ".cotal"), COTAL_SERVE_HEADLESS: "1",
    DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_LSP_DOWNLOAD: "1", OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: password,
  };
  Object.assign(process.env, env);
  return { cwd, env };
}

async function runSeat(input: { root: string; bin: string; line: 1 | 2; servers: string; model: Awaited<ReturnType<typeof skillModel>> }) {
  const { root, bin, line, servers, model } = input;
  const { cwd, env } = fixture(root, model.baseURL);
  if (line === 1) Object.assign(env, {
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "1", OPENCODE_FAST_BOOT: "1",
    npm_config_offline: "true", NPM_CONFIG_REGISTRY: "http://127.0.0.1:9", BUN_CONFIG_NO_INSTALL: "1",
  });
  const version = execFileSync(bin, ["--version"], { cwd, env, encoding: "utf8" }).trim();
  assert.match(version, new RegExp(`^(?:opencode\\s+)?v?${line}\\.`));
  console.log(`OpenCode ${version}`);
  const uid = mintLifecycleUid();
  const skills = prepareSeatSkills({ workspaceRoot: root, lifecycleUid: uid, agent: "skill_seat", space, choice: { skills: [generalRef] } });
  const dir = skills.dir!;
  const old = pinSkillReferences([codingRef])[0]!;
  const originalDir = storedPackageDir(old);
  const newRef = versionTwo(root);
  const personal = join(cwd, ".opencode", "skills", coding);
  mkdirSync(personal, { recursive: true });
  writeFileSync(join(personal, "SKILL.md"), markdown(coding, personalDescription));
  const launch = opencodeConnector.buildLaunch({ name: "skill_seat", id: "skill_seat", space, servers, workspaceRoot: root,
    cwd, events: false, model: pinnedModel, lifecycleUid: uid, skills });
  await withSeat(launch, cwd, { ...env, COTAL_OPENCODE_BIN: bin }, /\[cotal-serve\] (.+)/, async (handshake) => {
    const { port, session } = JSON.parse(handshake) as { port: number; session: string };
    const api = privateOpenCodeApi(`http://127.0.0.1:${port}`, auth);
    await skillTurns({ api, line, dir, session, model, originalDir, oldRef: `coding-skills@${old.version}/${coding}`, newRef, personal });
  });
}

/** Use the shared host's real catalog first, then withhold only that read-back. */
async function unconfirmedCatalog(api: ReturnType<typeof privateOpenCodeApi>, root: string, cwd: string) {
  const skills = prepareSeatSkills({ workspaceRoot: root, lifecycleUid: mintLifecycleUid(), agent: "report_probe", space, choice: { skills: [] } });
  const skillsDir = skills.dir!;
  const probeEnv = skillsEnv(skills);
  const previous = Object.entries(probeEnv).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, probeEnv);
  let listAvailable = true;
  const probeApi: typeof api = (path, ...args) => listAvailable ? api(path, ...args) : Promise.reject(new Error("fixture withheld OpenCode skill list"));
  const sync = openCode2SkillSync({ api: probeApi, directory: () => cwd, idle: () => true, context: () => { throw new Error("probe only reads the catalog"); }, shared: false });
  assert.ok(sync);
  try {
    sync.start();
    await reported(skillsDir, skills.view.revision, "listed");
    sync.stop();
    listAvailable = false;
    sync.start();
    const report = await until(() => {
      const current = readSeatSkillReport(skillsDir);
      return current?.state === "unconfirmed" ? current : undefined;
    }, "OpenCode catalog read back unconfirmed");
    assert.equal(report.revision, skills.view.revision);
    assert.match(report.reason ?? "", /did not give its skill list/);
    console.log("OpenCode 2: unavailable native catalog read-back reports unconfirmed");
  } finally {
    sync.stop();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

async function withSeat(launch: LaunchSpec, cwd: string, env: NodeJS.ProcessEnv, pattern: RegExp, run: (handshake: string) => Promise<void>) {
  const seat = spawn(launch.command, launch.args, { cwd, env: { ...launch.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const disarm = teardownOnSignal(seat);
  let output = "";
  let spawnError: Error | undefined;
  seat.once("error", (error) => { spawnError = error; });
  for (const stream of [seat.stdout!, seat.stderr!]) stream.on("data", (chunk) => { output += String(chunk); });
  try {
    const handshake = await until(() => {
      if (spawnError) throw spawnError;
      assert.ok(seat.exitCode === null && seat.signalCode === null, "seat exited before its handshake");
      return pattern.exec(output)?.[1];
    }, "OpenCode seat handshake");
    await run(handshake);
    assert.ok(seat.exitCode === null && seat.signalCode === null, "the original seat must still be running");
  } catch (error) {
    console.error(output);
    const boot = /OpenCode boot log: (.+)/.exec(output)?.[1];
    if (boot && existsSync(boot)) console.error(readFileSync(boot, "utf8").slice(-5000));
    throw error;
  } finally {
    if (seat.pid !== undefined) await killAndAwaitExit(seat);
    disarm();
    discardLaunchArtifacts(launch.artifacts);
  }
}

async function sharedSeats({ root, bin, servers, model }: Omit<Parameters<typeof runSeat>[0], "line">) {
  const { cwd, env } = fixture(root, model.baseURL);
  const start = opencodeConnector.startManagerHost;
  assert.ok(start);
  const close = await start({ workspace: root, space, binaries: { opencode: bin }, settings: {
    headless: true, admission: "open", directories: [cwd], model: pinnedModel,
  } });
  const peer = new CotalEndpoint({ servers, space, card: { name: "observer", id: "observer", kind: "agent" } });
  try {
    await peer.start();
    const opts = (name: string, refs: string[]): LaunchOpts => {
      const lifecycleUid = mintLifecycleUid();
      const skills = prepareSeatSkills({ workspaceRoot: root, lifecycleUid, agent: name, space, choice: { skills: refs } });
      return { cwd, name, id: name, space, servers, workspaceRoot: root, lifecycleUid, model: pinnedModel,
        resolvedBinaries: { opencode: bin }, events: false, skills };
    };
    const build = opencodeConnector.buildLaunch;
    assert.throws(() => build(opts("preselected", [generalRef])), /cannot keep skill choices separate/i);
    const a = opts("first_seat", []), b = opts("second_seat", []);
    const direct = async (seat: LaunchOpts, marker: string) => {
      const id = await until(() => peer.getRoster().find(row => row.card.name === seat.name && row.status !== "offline")?.card.id, `${seat.name} on the mesh`);
      await peer.unicast(id, marker);
    };
    const survivor = build(b);
    const sessionStatePath = survivor.sessionStatePath;
    assert.ok(sessionStatePath);
    const hostFile = survivor.env?.COTAL_SHARED_HOST_FILE;
    assert.ok(hostFile);
    const { url, auth: hostAuth } = JSON.parse(readFileSync(hostFile, "utf8")) as { url: string; auth: string };
    const api = privateOpenCodeApi(url, hostAuth);
    await withSeat(survivor, cwd, env, /\[cotal-session\] (\S+)/, async (second) => {
      await unconfirmedCatalog(api, root, cwd);
      await direct(b, "SKILL_SHARED_SINGLE");
      await model.offer("SKILL_SHARED_SINGLE");
      console.log("Shared OpenCode: one native seat reached the model");
      await withSeat(build(a), cwd, env, /\[cotal-session\] (\S+)/, async (first) => {
        assert.notEqual(first, second, "same-directory seats need distinct native sessions");
        const before = await listed(api, 2);
        const revision = changed(a.skills!.dir!, { add: pinSkillReferences([generalRef]) });
        const report = await reported(a.skills!.dir!, revision, "failed");
        assert.match(report.reason!, /cannot keep skill choices separate/i);
        assert.equal(report.applied, 0);
        const markers = ["SKILL_SHARED_FIRST", "SKILL_SHARED_SECOND"] as const;
        await Promise.all([direct(a, markers[0]), direct(b, markers[1])]);
        const offers = await Promise.all(markers.map(marker => model.offer(marker)));
        for (const [index, offer] of offers.entries()) {
          assert.ok(offer.every(message => !message.includes(markers[1 - index]!) && !message.includes(`<name>${general}</name>`)));
        }
        assert.deepEqual(await listed(api, 2), before, "a shared seat's refused selection must not change the host catalog");
        console.log("Shared OpenCode: distinct roots, separate parallel DMs, per-seat skill change refused");
      });
      await direct(b, "SKILL_SHARED_AFTER_STOP");
      const after = await model.offer("SKILL_SHARED_AFTER_STOP");
      assert.equal(JSON.parse(readFileSync(sessionStatePath, "utf8")).sessionId, second);
      assert.ok(after.some(message => message.includes("SKILL_SHARED_SECOND")), "the survivor must keep its conversation after the other seat stops");
      console.log("Shared OpenCode: the surviving seat reached the model with its original conversation");
    });
  } finally {
    try { await peer.stop(); } finally { await close(); }
  }
}

async function skillTurns({ api, line, dir, session, model, originalDir, oldRef, newRef, personal }: {
  api: ReturnType<typeof privateOpenCodeApi>; line: 1 | 2; dir: string; session: string; model: Awaited<ReturnType<typeof skillModel>>;
  originalDir: string; oldRef: string; newRef: string; personal: string;
}) {
  const updates = (references: string[]) => changed(dir, { add: pinSkillReferences(references) });
  async function turn(phase: string, revision: number, state: SkillReportState) {
    const marker = `SKILL_PROOF_${line}_${phase}`;
    const report = observe ? readSeatSkillReport(dir) : await reported(dir, revision, state);
    if (observe) console.log(`OBSERVE ${line} ${phase}: report=${report?.state ?? "absent"}`);
    const offer = await prompt(api, line, session, marker, model).catch(async (error: unknown) => {
      console.error("Session messages:", JSON.stringify(await api(line === 2 ? `/api/session/${session}/message` : `/session/${session}/message`)).slice(-5000));
      throw error;
    });
    const list = (await listed(api, line)).map((skill) => ({ ...skill, path: skill.path && existsSync(skill.path) ? realpathSync(skill.path) : skill.path }));
    console.log(`${line} ${phase}: listed=${JSON.stringify(list.filter(({ name }) => name === general || name === coding))}`);
    return { offer, list, report };
  }
  const initial = await turn("INITIAL", 1, "listed");
  assert.ok(initial.offer.some((message) => message.includes(`<name>${general}</name>`)));
  assert.ok(initial.offer.some((message) => message.includes(personalDescription)));
  const added = !observe && line === 2 ? await heldChange({ api, dir, session, model, oldRef }) : updates([oldRef]);
  const add = await turn("ADD", added, line === 2 ? "listed" : "needs-restart");
  const newer = await turn("VERSION", updates([newRef]), line === 2 ? "listed" : "needs-restart");
  if (!observe && line === 2) await openNewVersion(api, session, model);
  const removed = await turn("OFF", changed(dir, { remove: [{ package: "general-skills" }, { package: "coding-skills" }] }), line === 2 ? "listed" : "needs-restart");
  if (observe) return;
  if (line === 1) {
    for (const turn of [add, newer, removed]) {
      assert.deepEqual(turn.list, initial.list);
      assert.ok(turn.offer.some((message) => message.includes(`<name>${general}</name>`) && message.includes(personalDescription)));
      assert.ok(turn.offer.every((message) => !message.includes(v2Description) && !message.includes(originalDescription)));
      assert.equal(turn.report?.applied, 1);
    }
    assert.match(removed.report!.reason!, /OpenCode.*restart/i);
    console.log("OpenCode 1: reported needs-restart for every change; native list and model offer stayed unchanged");
    return;
  }
  assert.ok(add.list.some(({ name, path }) => name === coding && path?.startsWith(originalDir)));
  assert.match(skillUpdate(add.offer), new RegExp(`<name>${coding}</name>[\\s\\S]*${originalDescription}`));
  assert.match(skillUpdate(newer.offer), /SKILL_VERSION_TWO/);
  assert.ok(newer.list.some(({ name, description }) => name === coding && description === v2Description));
  assert.ok(newer.report?.skills.some(({ name, from, path }) => name === coding && from === "managed" && path === newer.list.find((entry) => entry.name === coding)?.path));
  assert.match(skillUpdate(removed.offer), /PERSONAL_SKILL/);
  assert.doesNotMatch(skillUpdate(removed.offer), new RegExp(`<name>${general}</name>|SKILL_VERSION_TWO`));
  assert.ok(removed.offer.some((message) => message.includes(`no longer available and must not be used: ${general}`)));
  assert.ok(!removed.list.some(({ name }) => name === general));
  assert.ok(removed.report?.skills.some(({ name, from, path }) => name === coding && from === "other" && path === join(personal, "SKILL.md")));
  assert.equal(readFileSync(join(personal, "SKILL.md"), "utf8"), markdown(coding, personalDescription));
  await assert.rejects(api(`/api/session/${session}/prompt`, { method: "POST", body: JSON.stringify({ text: "Use a removed skill", skills: [{ id: general }] }) }), /\b400\b/);
  console.log("OpenCode 2: held turn completed; next requests added, replaced and withdrew managed skills; personal copy stayed");
}

async function openNewVersion(api: ReturnType<typeof privateOpenCodeApi>, session: string, model: Awaited<ReturnType<typeof skillModel>>) {
  const marker = "SKILL_PROOF_OPEN_VERSION";
  await api(`/api/session/${session}/prompt`, { method: "POST", body: JSON.stringify({ text: marker, skills: [{ id: coding }] }) });
  const messages = await model.offer(marker);
  assert.ok(messages.some((message) => message.includes("<skill_content") && message.includes(v2Description)), "the native skill opened the new body");
  await nativeIdle(api, 2, session);
}

async function heldChange({ api, dir, session, model, oldRef }: {
  api: ReturnType<typeof privateOpenCodeApi>; dir: string; session: string;
  model: Awaited<ReturnType<typeof skillModel>>; oldRef: string;
}) {
  const release = model.hold();
  const marker = "SKILL_PROOF_HELD";
  const turn = prompt(api, 2, session, marker, model);
  try {
    const offer = await turn;
    assert.ok(offer.some((message) => message.includes(personalDescription)));
    const revision = changed(dir, { add: pinSkillReferences([oldRef]) });
    await until(() => {
      const report = readSeatSkillReport(dir);
      assert.notEqual(report?.applied, revision, "the change must wait for the in-flight model request");
      return report?.revision === revision && report.state === "waiting" ? true : undefined;
    }, "held skill change");
    return revision;
  } finally { release(); }
}

function skillUpdate(messages: string[]): string {
  const current = messages.findLast((message) => message.includes("<name>") && message.includes("<description>"));
  assert.ok(current, "no skill offer in the recorded request");
  return current;
}

function changed(dir: string, change: Parameters<typeof changeSeatSkills>[2]): number {
  const result = changeSeatSkills(dir, undefined, change);
  if (!result.ok) throw new Error(result.refusal.message);
  return result.stored.selection.revision;
}

async function reported(dir: string, revision: number, state: SkillReportState): Promise<SkillReport> {
  return until(() => {
    const report = readSeatSkillReport(dir);
    if (!report || report.revision !== revision || report.state === "waiting" || report.state === "unconfirmed") return undefined;
    assert.equal(report.state, state, JSON.stringify(report));
    return report;
  }, `skill revision ${revision} ${state}`);
}

async function listed(api: ReturnType<typeof privateOpenCodeApi>, line: 1 | 2) {
  type Entry = { id?: string; name: string; path?: string; location?: string; description?: string };
  const skills = line === 2 ? (await api<{ data: Entry[] }>("/api/skill")).data : await api<Entry[]>("/skill");
  return skills.map((skill) => ({ name: skill.id ?? skill.name, path: skill.path ?? skill.location, description: skill.description }));
}

async function prompt(api: ReturnType<typeof privateOpenCodeApi>, line: 1 | 2, id: string, marker: string, model: Awaited<ReturnType<typeof skillModel>>) {
  const path = line === 2 ? `/api/session/${id}/prompt` : `/session/${id}/prompt_async`;
  const body = line === 2 ? { text: marker } : { parts: [{ type: "text", text: marker }] };
  await api(path, { method: "POST", body: JSON.stringify(body) });
  const offer = await model.offer(marker);
  if (marker !== "SKILL_PROOF_HELD") await nativeIdle(api, line, id);
  return offer;
}

async function nativeIdle(api: ReturnType<typeof privateOpenCodeApi>, line: 1 | 2, id: string) {
  if (line === 1) await sleep(100);
  await until(async () => {
    if (line === 1) return sessionStatusIdle(await api("/session/status"), id) || undefined;
    const active = activeSessionsOf(await api("/api/session/active"));
    return active && !(id in active) ? true : undefined;
  }, `OpenCode ${line} turn completion`);
}

async function main() {
  const v2 = process.env.OPENCODE2_BIN;
  assert.ok(v2, "Set OPENCODE2_BIN to the OpenCode 2 executable");
  const root = mkdtempSync(join(tmpdir(), "ocsk-"));
  const port = await freePort();
  const servers = `nats://127.0.0.1:${port}`;
  const broker = spawn(process.env.NATS_SERVER_BIN ?? "nats-server", ["-js", "-n", SMOKE_BROKER_TOKEN, "-a", "127.0.0.1", "-p", String(port), "-sd", join(root, "js")], { stdio: "ignore" });
  const disarm = teardownOnSignal(broker, root);
  let model: Awaited<ReturnType<typeof skillModel>> | undefined;
  try {
    model = await skillModel();
    await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
    await seedChannelRegistry({ servers, space, file: { defaults: { replay: false }, channels: {} } });
    const privateSeats = [[2, v2], [1, process.env.OPENCODE1_BIN ?? "opencode"]] as const;
    const sharedOnly = process.argv.includes("--shared-only");
    const privateLine = process.argv.includes("--private-v1-only") ? 1 : process.argv.includes("--private-v2-only") ? 2 : undefined;
    for (const [line, bin] of privateSeats) {
      if (sharedOnly || (privateLine !== undefined && privateLine !== line)) continue;
      const home = join(root, `line-${line}`);
      mkdirSync(home);
      await runSeat({ root: home, line, bin, servers, model });
    }
    if (!observe && privateLine === undefined) {
      const home = join(root, "shared");
      mkdirSync(home);
      await sharedSeats({ root: home, bin: v2, servers, model });
    }
  } finally {
    await model?.close();
    await killAndAwaitExit(broker);
    disarm();
    rmSync(root, { recursive: true, force: true });
  }
  console.log("OpenCode skill proof passed");
}

await main().catch((error: unknown) => { console.error((error as Error).stack); process.exitCode = 1; });
