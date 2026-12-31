import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createSpaceAuth, mintCreds, newIdentity, setupSpaceStreams } from "@cotal-ai/core";
import { createSuite, makeSeatRoot, skipSuite } from "@cotal-ai/smoke-kit";
import { authDir, mcpConsentPath, saveSpaceAuth, setMcpConsent, workspaceSecretStore } from "@cotal-ai/workspace";
import "../../../extensions/pi/dist/index.js";
import { Manager } from "../dist/index.js";
import { readSeatRecord, seatRecordPath } from "../src/resume.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

if (process.platform !== "linux") skipSuite("the Pi restart fixture uses a shell launcher and Linux PTY");

const root = realpathSync(makeSeatRoot("pi-wake-"));
const home = join(root, "home"), bin = join(root, "bin"), agent = join(home, ".pi", "agent");
const sessions = join(root, "private-pi-sessions"), journal = join(root, "launches.jsonl");
const customAgent = join(root, "private-pi-agent"), customSessions = join(root, "session-env-override");
const fixture = join(import.meta.dirname, "_pi-wake-host.mjs");
const fake = join(import.meta.dirname, "../../../extensions/pi/smoke/fake-pi.mjs");
const program = process.env.COTAL_SMOKE_REAL_PI;
for (const dir of [agent, bin, sessions, customAgent, customSessions, join(home, ".config", "cotal"), join(root, ".cotal", "agents")])
  mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProjectTrust: "always", sessionDir: sessions }));
writeFileSync(join(customAgent, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
writeFileSync(join(home, ".config", "cotal", "config.json"), JSON.stringify({ spawn: { env: ["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"] } }));
writeFileSync(join(bin, "pi"), `#!/bin/sh
export FAKE_PI_LOG='${journal}' PI_WAKE_ROOT='${root}' FAKE_PI_HOST='${fixture}'
case " $* " in
  *' --extension '*) printf '{"name":"%s","mcp":"%s"}\\n' "$COTAL_NAME" "$COTAL_MCP_FROM_CLOUD" >> '${journal}'
     ${program ? `exec '${program}' --offline "$@" --extension '${fixture}'` : `exec '${process.execPath}' '${fake}' "$@"`} ;;
  *) ${program ? `exec '${program}' "$@"` : `exec '${process.execPath}' '${fake}' "$@"`} ;;
esac
`, { mode: 0o700 });
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") || key.startsWith("PI_CODING_AGENT_") || key.endsWith("_API_KEY")) delete process.env[key];
Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), COTAL_HOME: join(root, "cotal-home"),
  PATH: [bin, process.env.PATH ?? ""].join(delimiter), DO_NOT_TRACK: "1", COTAL_SKIP_ASSIST: "1" });

const space = `pi-wake-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
saveSpaceAuth(authDir(root), auth);
const broker = await bootBroker(auth);
const manager = () => new Manager({ space, servers: broker.servers, workspaceRoot: root, runtime: "pty" });
const receipt = (reply: Awaited<ReturnType<Manager["wake"]>>) => reply.data as { sessionId: string; lifecycleUid: string; conversation?: string } | undefined;
const { check, finish } = createSuite();

async function observedSession(name: string): Promise<{ path: string; id: string; persona: string }> {
  const observation = join(root, `${name}.json`);
  for (let tries = 0; tries < 200 && !existsSync(observation); ++tries) await delay(50);
  return JSON.parse(readFileSync(observation, "utf8"));
}

const cases = ["kept", "agent-env-kept", "session-env-kept", "removed", "late-file-removed", "late-file-kept",
  "file-link", "parent-link", "old-kept", "old-removed", "existing-parent-link-kept", "invalid-at-sleep", "no-file-at-sleep"] as const;
type TestCase = typeof cases[number];
const linkedSessions = join(root, "linked-sessions");
symlinkSync(sessions, linkedSessions);

/** Change only the sleeping seat's file or its test-owned record, while its Manager is stopped. */
function prepareWake(test: TestCase, name: string, path: string, id: string) {
  if (test.startsWith("old-")) {
    const file = seatRecordPath(root, space, name);
    const record = JSON.parse(readFileSync(file, "utf8"));
    delete record.sleep.sessionFile;
    if (test === "old-removed") delete record.sleep.sessionDigest;
    writeFileSync(file, JSON.stringify(record));
  }
  if (test.startsWith("late-file-")) writeFileSync(path, testTranscript(id, root));
  if (test.endsWith("removed")) rmSync(path);
  if (test === "file-link") {
    renameSync(path, `${path}.moved`);
    symlinkSync(`${path}.moved`, path);
  }
  if (test === "parent-link") {
    renameSync(sessions, `${sessions}.moved`);
    symlinkSync(`${sessions}.moved`, sessions);
  }
  rmSync(join(root, `${name}.json`));
}

function testTranscript(id: string, cwd: string) {
  return JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: new Date().toISOString() }) + "\n";
}

const launches = (name: string) => (existsSync(journal) ? readFileSync(journal, "utf8").split("\n").filter(Boolean) : [])
  .map((line) => JSON.parse(line) as { name?: string; mcp?: string }).filter((launch) => launch.name === name);
const launchCount = (name: string) => launches(name).length;

async function checkSleepRefusal(first: Manager, name: string, path: string, test: "invalid-at-sleep" | "no-file-at-sleep") {
  const marker = join(root, `${name}.no-file`);
  if (test === "no-file-at-sleep") writeFileSync(marker, "");
  else {
    renameSync(path, `${path}.saved`);
    mkdirSync(path);
  }
  const seat = first["agents"].get(name);
  const slept = await first.sleep(name);
  if (test === "no-file-at-sleep") rmSync(marker);
  else {
    rmSync(path, { recursive: true });
    renameSync(`${path}.saved`, path);
  }
  const running = first["agents"].get(name) === seat && seat?.handle.status() === "running";
  const again = running ? await first.sleep(name) : undefined;
  check(`${test}: sleep refuses before stopping Pi and lets it sleep again once the problem is fixed`,
    !slept.ok && slept.code === "DEPENDENCY_UNAVAILABLE" && slept.outcome === "not-executed" &&
    !JSON.stringify(slept).includes(path) && running && again?.ok === true, { slept, running, again });
}

async function runCase(test: TestCase) {
  const name = `pi-${test}`;
  writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\n---\nWait without making a model call.\n`);
  const first = manager();
  let firstStopped = false;
  let second: Manager | undefined;
  if (test === "agent-env-kept") process.env.PI_CODING_AGENT_DIR = customAgent;
  if (test === "session-env-kept") process.env.PI_CODING_AGENT_SESSION_DIR = customSessions;
  if (test === "existing-parent-link-kept") process.env.PI_CODING_AGENT_SESSION_DIR = linkedSessions;
  if (test === "kept") setMcpConsent(true);
  try {
    await first.start();
    const started = await first.startAgent({ name, agent: "pi", events: false });
    assert.ok(started.ok, JSON.stringify(started));
    const { path, id } = await observedSession(name);
    const expectedDir = test === "agent-env-kept" ? join(customAgent, "sessions", `--${root.slice(1).replaceAll("/", "-")}--`)
      : test === "session-env-kept" ? customSessions : test === "existing-parent-link-kept" ? linkedSessions : sessions;
    assert.equal(dirname(path), expectedDir, "Pi is using the configured session directory");
    assert.equal(existsSync(path), !test.startsWith("late-file-"));
    if (test === "invalid-at-sleep" || test === "no-file-at-sleep") return await checkSleepRefusal(first, name, path, test);
    const slept = await first.sleep(name);
    assert.ok(slept.ok, JSON.stringify(slept));
    assert.equal(receipt(slept)?.sessionId, id);
    await first.stop();
    firstStopped = true;
    const record = readSeatRecord(root, space, name);
    assert.equal(record?.state, "asleep");
    if (test !== "existing-parent-link-kept") assert.equal(record.sleep?.sessionDigest !== undefined, !test.startsWith("late-file-"));
    prepareWake(test, name, path, id);
    if (test === "kept") setMcpConsent(false);
    second = manager();
    await second.start();
    assert.ok(!JSON.stringify(second["sleepComponent"].listRows()).includes(path), "sleeping seat rows omit the private path");
    const count = launchCount(name);
    const woke = await second.wake(name);
    const data = receipt(woke);
    if (test.endsWith("kept")) {
      const current = woke.ok ? await observedSession(name) : undefined;
      check(`${test}: exact conversation reopened after restart`, woke.ok && data?.conversation === "same" &&
        data.sessionId === id && current?.path === path && data.lifecycleUid === receipt(slept)?.lifecycleUid &&
        !current.persona.includes("was gone") && record.sleep?.sessionFile === realpathSync(path) &&
        (test !== "existing-parent-link-kept" || record.sleep.sessionDigest !== undefined), woke);
      if (test === "kept") {
        check("a wake reads the setting for MCP servers from Cloud again: on at the start, off after `deny`",
          launches(name).map((launch) => launch.mcp).join() === "1,0", launches(name));
        rmSync(mcpConsentPath());
      }
    } else if (test.endsWith("link")) {
      check(`${test}: wake refuses before Pi starts and leaves the seat asleep`, !woke.ok && woke.outcome === "not-executed" &&
        woke.error?.includes("could not verify whether its saved conversation is still there") === true && !woke.error.includes(path) &&
        launchCount(name) === count && readSeatRecord(root, space, name)?.state === "asleep", woke);
    } else if (test === "old-removed") {
      check(`${test}: an old entry cannot reopen a missing transcript and does not recreate its id`,
        !woke.ok && woke.code === "OPERATION_FAILED" && launchCount(name) === count + 1 &&
        !existsSync(path) && readSeatRecord(root, space, name)?.state === "asleep", woke);
    } else {
      const current = woke.ok ? await observedSession(name) : undefined;
      check(`${test}: wake does not create an empty conversation under the old id`,
        woke.ok && data?.conversation === "fresh" && data.sessionId !== id && !existsSync(path) &&
        current?.persona.includes(`Your earlier conversation ${id} was gone when you woke`) === true, woke);
    }
  } finally {
    if (test === "parent-link" && existsSync(`${sessions}.moved`)) {
      rmSync(sessions);
      renameSync(`${sessions}.moved`, sessions);
    }
    await second?.stop({ withAgents: true });
    if (!firstStopped) await first.stop({ withAgents: true });
    delete process.env.PI_CODING_AGENT_DIR;
    delete process.env.PI_CODING_AGENT_SESSION_DIR;
  }
}

let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
try {
  await setupSpaceStreams({ space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(root).identity });
  for (const test of cases) if (!program || test !== "no-file-at-sleep") await runCase(test);
} finally {
  await delivery?.stop();
  await broker.stop();
  rmSync(root, { recursive: true, force: true });
}
finish();
