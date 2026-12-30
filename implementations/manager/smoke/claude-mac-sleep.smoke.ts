/**
 * A Claude Code seat on macOS sleeps and wakes in the same conversation, and only while no other account could write to it.
 *
 * Live: a JWT-auth scratch broker, the delivery daemon, the real Manager and the real Claude Code connector, which runs a scripted `claude` under a
 * private HOME (`claude-session-proof-seat.mjs`). The access lists are real ones, set with `chmod +a`.
 *
 *  - The look at access lists itself: none, one on the folder, one on the file, an entry that only denies, and paths it can't answer for.
 *  - Before a sleep: with an access list on the folder or on the file, or with a conversation that a wake would not find, the agent keeps running.
 *  - After it: the wake is refused while a list stands there, the agent keeps its name and its conversation, and without the list it wakes.
 *  - A list that appears while the conversation is read refuses the launch.
 *  - An agent whose process ended by itself goes on in its conversation too, and a refused wake starts nothing in its place.
 *  - A requested stop works whatever stands on the folder.
 *  - An agent without Claude Code's screen sleeps and wakes in the same way.
 *
 * Run: pnpm smoke:manager-claude-mac-sleep
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CotalEndpoint, createSpaceAuth, macAccessListGap, mintCreds, mintLifecycleUid, newIdentity, provisionAgent, setupSpaceStreams, type LaunchOpts } from "@cotal-ai/core";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { authDir, openFolderWriterGap, saveSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { Manager } from "../dist/index.js";
import "../../../extensions/connector-claude-code/dist/index.js";
import { managedReopenArgs } from "../../../extensions/connector-claude-code/src/session-reopen.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

if (process.platform !== "darwin") skipSuite("macOS access lists are required");

const here = dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
const check = (label: string, condition: boolean, detail?: unknown): void => {
  console.log(`${condition ? "PASS" : "FAIL"} ${label}${detail === undefined || condition ? "" : ` ${JSON.stringify(detail)}`}`);
  if (condition) passed++; else failed++;
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(probe: () => T | undefined | false, ms: number): Promise<T | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) { const value = probe(); if (value) return value; }
  return undefined;
}
const chmod = (...args: string[]) => execFileSync("/bin/chmod", args, { stdio: ["ignore", "ignore", "inherit"] });
const allow = (path: string) => chmod("+a", "user:nobody allow write", path);
const clear = (path: string) => chmod("-N", path);

const root = realpathSync(mkdtempSync(join(tmpdir(), "cms-")));
const home = join(root, "home"), profile = join(root, "profile"), bin = join(root, "bin"), agents = join(root, ".cotal", "agents");
// Claude Code shortens the folder name it makes from a path this long, so the connector doesn't guess it.
const far = join(root, "f".repeat(229 - root.length)), unseen = join(root, "unseen");
for (const dir of [home, profile, bin, agents, far, unseen]) mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${join(here, "claude-session-proof-seat.mjs")}" "$@"\n`);
chmodSync(join(bin, "claude"), 0o700);
for (const dir of [root, far, unseen]) writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["seat.cjs"] } } }));
writeFileSync(join(profile, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }), { mode: 0o600 });
for (const seat of ["dozer", "far-dozer", "structured-dozer"]) writeFileSync(join(agents, `${seat}.md`), `---\nname: ${seat}\nrole: worker\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nClaude seat.\n`);
Object.assign(process.env, { HOME: home, CLAUDE_CONFIG_DIR: profile, COTAL_HOME: join(root, "cotal-home"), PATH: [bin, process.env.PATH ?? ""].join(delimiter) });
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_HOME") delete process.env[key];

type LogEntry = { seat?: string; pid?: number; argv?: string[]; hook?: string; reply?: string };
const logOf = (folder: string): LogEntry[] => {
  const path = join(folder, "claude-log.jsonl"), text = existsSync(path) ? readFileSync(path, "utf8") : "";
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogEntry);
};
const launches = () => logOf(root).filter((entry) => entry.argv);
const flagOf = (argv: readonly string[] | undefined, name: string): string | undefined => argv?.[argv.indexOf(name) + 1 || argv.length];

{
  const folder = join(root, "looked at"), file = join(folder, "a file");
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(file, "x", { mode: 0o600 });
  check("no access list on either path: nothing to say", macAccessListGap([folder, file]) === undefined, macAccessListGap([folder, file]));
  for (const [path, kind] of [[folder, "folder"], [file, "file"]] as const) {
    allow(path);
    const found = macAccessListGap([folder, file]);
    check(`an access list on the ${kind} is found there`, found?.path === path && found.reason === "has an access list", found);
    clear(path);
  }
  chmod("+a", "everyone deny delete", file);
  const denied = macAccessListGap([folder, file]);
  check("an entry that only denies counts as an access list", denied?.path === file && denied.reason === "has an access list", denied);
  clear(file);
  const lines = join(root, "one\nand two");
  mkdirSync(lines, { mode: 0o700 });
  const unclear = [macAccessListGap([folder, join(folder, "missing")]), macAccessListGap([lines])];
  check("a missing path and a path over two lines can't be answered for", unclear.every((found) => found?.reason === "could not be checked for an access list"), unclear);
}

const space = `claude-mac-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const broker = await bootBroker(auth);
let manager: Manager | undefined, peer: CotalEndpoint | undefined, provisioner: CotalEndpoint | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
try {
  saveSpaceAuth(authDir(root), auth);
  manager = new Manager({ space, servers: broker.servers, runtime: "pty", workspaceRoot: root });
  await setupSpaceStreams({ servers: broker.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(root).identity });
  await manager.start();
  provisioner = new CotalEndpoint({ space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "provisioner"), card: { name: "prov", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false });
  provisioner.on("error", () => {});
  await provisioner.start();
  const peerId = newIdentity(), lifecycleUid = mintLifecycleUid();
  const creds = await provisionAgent(provisioner, auth, peerId, { subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], role: "worker", lifecycleUid });
  peer = new CotalEndpoint({ space, servers: broker.servers, creds, lifecycleUid, card: { id: peerId.id, name: "peer", kind: "agent" }, channels: ["general"], consume: false });
  peer.on("error", () => {});
  await peer.start();
  const mesh = peer, owner = manager;
  const row = (name: string) => mesh.getRoster().find((entry) => entry.card.name === name);
  /** Give the seat one turn, so that it has a saved conversation, and wait until it is idle again. */
  const turn = async (name: string, folder: string, text: string): Promise<void> => {
    assert.ok(await until(() => row(name)?.status === "idle", 30_000), `${name} is not idle`);
    // The row stands before the session does, and a message that comes in between starts no turn of its own.
    assert.ok(await until(() => { const seen = logOf(folder), pid = seen.at(-1)?.pid; return seen.some((entry) => entry.pid === pid && entry.hook === "SessionStart"); }, 30_000), `${name}'s session did not start`);
    await mesh.unicastAttributed(row(name)!.card.id, text);
    assert.ok(await until(() => logOf(folder).some((entry) => entry.hook === "Stop") && logOf(folder).some((entry) => entry.hook === "UserPromptSubmit" && entry.reply?.includes(text)), 30_000), `${name} took no turn: ${JSON.stringify(logOf(folder).slice(-6)).slice(0, 2000)}`);
    assert.ok(await until(() => row(name)?.status === "idle", 15_000), `${name} is not idle after its turn`);
  };

  const started = await owner.startAgent({ name: "dozer", agent: "claude", events: false });
  assert.ok(started.ok, started.error);
  await turn("dozer", root, "FIRST_TURN");
  const session = flagOf(launches()[0]?.argv, "--session-id");
  assert.ok(session);
  const project = join(profile, "projects", root.replace(/[^A-Za-z0-9]/g, "-")), transcript = join(project, `${session}.jsonl`);
  const running = () => owner["agents"].get("dozer")?.handle.status() === "running";

  for (const [path, words] of [[project, "its Claude project folder has an access list"], [transcript, "its conversation file has an access list"]] as const) {
    allow(path);
    const refused = await owner.sleep("dozer");
    clear(path);
    check(`sleep is refused: ${words}`, !refused.ok && refused.outcome === "not-executed" && refused.error === `dozer cannot sleep: ${words}` && running(), refused);
  }
  chmodSync(project, 0o770);
  const shared = await owner.sleep("dozer");
  chmodSync(project, 0o700);
  check("sleep is refused while the folder's group may write it", !shared.ok && /^dozer cannot sleep: its Claude project folder /.test(shared.error ?? "") && running(), shared);
  await turn("dozer", root, "STILL_WORKING_AFTER_THE_REFUSALS");
  check("the agent that stayed awake takes its next turn in the same process", launches().length === 1, launches().length);

  /** Wake once with a list on the folder and once with one on the file, then without. The seat must come back into its conversation. */
  const wakeWhenClear = async (what: string): Promise<void> => {
    const before = launches().length, saved = readFileSync(transcript, "utf8");
    for (const [path, words] of [[project, "the project folder has an access list"], [transcript, "the conversation file has an access list"]] as const) {
      allow(path);
      const refused = await owner.wake("dozer");
      clear(path);
      check(`${what}: a wake is refused because ${words}, and nothing is started`, !refused.ok && refused.error?.includes(words) === true && !refused.error.includes(session)
        && launches().length === before && readFileSync(transcript, "utf8") === saved && owner["sleepComponent"].asleepEntry("dozer") !== undefined, refused);
    }
    const woke = await owner.wake("dozer");
    const data = woke.data as { sessionId?: string; conversation?: string } | undefined;
    const argv = launches().at(-1)?.argv;
    check(`${what}: without the list the agent wakes in the same conversation`, woke.ok === true && data?.conversation === "same" && data.sessionId === session
      && launches().length === before + 1 && flagOf(argv, "--resume") === transcript && !argv!.includes("--session-id") && !argv!.includes("--fork-session"), { woke, argv });
  };

  const slept = await owner.sleep("dozer");
  check("sleep succeeds and records the conversation the launch pinned", slept.ok === true && (slept.data as { sessionId?: string }).sessionId === session, slept);
  assert.ok(await until(() => row("dozer")?.status === "asleep", 10_000));
  await mesh.unicastAttributed(row("dozer")!.card.id, "SENT_WHILE_IT_SLEPT");
  await wakeWhenClear("after a sleep");
  const woken = launches().at(-1)?.pid;
  check("a message sent while it slept reaches the woken agent", await until(() => logOf(root).some((entry) => entry.pid === woken && entry.reply?.includes("SENT_WHILE_IT_SLEPT")), 30_000) === true);

  await turn("dozer", root, "BEFORE_THE_PROCESS_ENDS");
  process.kill(launches().at(-1)!.pid!, "SIGKILL");
  assert.ok(await until(() => owner["sleepComponent"].asleepEntry("dozer") !== undefined, 30_000), "the ended agent was not kept");
  await wakeWhenClear("after its process ended");

  await turn("dozer", root, "BEFORE_A_REQUESTED_STOP");
  allow(project);
  const stopped = await owner.sleep("dozer", undefined, { now: true });
  clear(project);
  check("a requested stop works although an access list stands on the folder", stopped.ok === true && owner["sleepComponent"].asleepEntry("dozer") !== undefined, stopped);
  await wakeWhenClear("after a requested stop");

  const opts = { space, name: "dozer", lifecycleUid: "a".repeat(32), cwd: root, reopenSession: session, folderWriterGap: openFolderWriterGap } as LaunchOpts;
  check("the connector's own check accepts the conversation as it is", JSON.stringify(await managedReopenArgs(opts, process.env)) === JSON.stringify(["--resume", transcript]));
  // The first look is over when the call returns; the child that reads the conversation has not answered yet.
  const reading = managedReopenArgs(opts, process.env).then(() => "accepted", (error: Error) => error.message);
  allow(project);
  const during = await reading;
  clear(project);
  check("an access list that appears while the conversation is read refuses it", during.includes("the project folder has an access list"), during);

  const away = await owner.startAgent({ name: "far-dozer", agent: "claude", events: false, cwd: far });
  assert.ok(away.ok, away.error);
  await turn("far-dozer", far, "TURN_FAR_AWAY");
  const unfound = await owner.sleep("far-dozer");
  check("an agent whose conversation a wake would not find keeps running", !unfound.ok && unfound.outcome === "not-executed" && /could not verify its saved conversation file/.test(unfound.error ?? "")
    && owner["agents"].get("far-dozer")?.handle.status() === "running", unfound);

  // Without Claude Code's screen there are no hooks: a turn is over when the agent is idle and its text is in the log.
  const screenless = "structured-dozer", said = (text: string) => logOf(unseen).some((entry) => entry.reply?.includes(text));
  const begun = await owner.startAgent({ name: screenless, agent: "claude", events: false, cwd: unseen, launchOptions: { "seat-mode": "structured" } });
  assert.ok(begun.ok, begun.error);
  assert.ok(await until(() => row(screenless)?.status === "idle", 30_000), "the agent without a screen is not idle");
  await mesh.unicastAttributed(row(screenless)!.card.id, "TURN_WITHOUT_A_SCREEN");
  assert.ok(await until(() => said("TURN_WITHOUT_A_SCREEN"), 30_000), "the agent without a screen took no turn");
  const own = flagOf(logOf(unseen).find((entry) => entry.argv)?.argv, "--session-id");
  assert.ok(own);
  const ownProject = join(profile, "projects", unseen.replace(/[^A-Za-z0-9]/g, "-")), ownFile = join(ownProject, `${own}.jsonl`);
  /** Its row can still say idle from before the turn, so a sleep refused for that turn is asked for again. */
  const rest = async () => {
    for (const end = Date.now() + 15_000; ; await wait(100)) {
      const answer = await owner.sleep(screenless);
      if (Date.now() > end || !/Claude turn is active/.test(answer.error ?? "")) return answer;
    }
  };
  for (const [path, words] of [[ownProject, "its Claude project folder has an access list"], [ownFile, "its conversation file has an access list"]] as const) {
    allow(path);
    const refused = await rest();
    clear(path);
    check(`without a screen, sleep is refused: ${words}`, !refused.ok && refused.error === `${screenless} cannot sleep: ${words}` && owner["agents"].get(screenless)?.handle.status() === "running", refused);
  }
  const resting = await rest();
  check("without a screen, sleep records the conversation the launch pinned", resting.ok === true && (resting.data as { sessionId?: string }).sessionId === own, resting);
  const risen = await owner.wake(screenless), risenArgv = logOf(unseen).filter((entry) => entry.argv).at(-1)?.argv;
  check("without a screen, the agent wakes in the same conversation and in the same mode", risen.ok === true && (risen.data as { conversation?: string }).conversation === "same"
    && flagOf(risenArgv, "--resume") === ownFile && flagOf(risenArgv, "--input-format") === "stream-json" && !risenArgv!.includes("--session-id"), { risen, risenArgv });
} catch (error) {
  check(`scenario threw: ${(error as Error).stack ?? String(error)}`, false);
} finally {
  await peer?.stop().catch(() => {});
  await provisioner?.stop().catch(() => {});
  await manager?.stop({ withAgents: true }).catch(() => {});
  await delivery?.stop().catch(() => {});
  await broker.stop();
  rmSync(root, { recursive: true, force: true });
}
const EXPECTED_CHECKS = 28;
if (passed + failed !== EXPECTED_CHECKS) { console.log(`SUITE INCOMPLETE: ran ${passed + failed} of ${EXPECTED_CHECKS} checks`); failed++; }
emitSentinel({ passed, failed });
process.exit(failed === 0 ? 0 : 1);
