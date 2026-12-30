/**
 * A Claude Code seat sleeps and wakes in the same conversation, and a message sent while it slept
 * reaches it after the wake.
 *
 * The same Manager also puts a seat without a terminal to sleep after it refuses an active turn,
 * rolls back an unconfirmed stop, and delivers mail to the resumed session once.
 *
 * Live: a JWT-auth scratch broker, the delivery daemon, the real Manager and the real Claude Code
 * connector, which runs a scripted `claude` under a private HOME. It answers the channels gate,
 * starts the launch's real `cotal` MCP server, drives the plugin's real hook relay, and logs its
 * argv and every hook reply to `claude-log.jsonl` in the workspace.
 *
 * Three more seats wake on a slow host: one whose woken program starts its session 19 s after it
 * begins, inside the readiness budget the wake started with, wakes in the same conversation; one whose
 * woken program launches its MCP server 20 s after it begins and starts its session 12 s after that
 * launch wakes too, since the session proof keeps 15 s after a late join; one whose woken program
 * never starts its session stays asleep, and the wake gives up by the later of the budget's end and
 * 15 s after joining.
 *
 * Two more seats have work that goes on outside a turn: plain sleep refuses while it runs, `--now` does not,
 * and a check gives the answer plain sleep would give and leaves the seat as it was.
 *
 * Claude Code saves a conversation with its first turn. A seat of either kind that has had none sleeps, and its wake
 * begins another conversation under the same lifecycle. One that still owes its start's task stays awake.
 *
 * Run: pnpm smoke:manager-claude-sleep-wake
 */
import assert from "node:assert/strict";
import { ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { CotalEndpoint, createSpaceAuth, DEV_OWNER, discardLaunchArtifacts, dmDurable, dmStream, mintCreds, mintLifecycleUid, newIdentity, provisionAgent, setupSpaceStreams, type ControlReply } from "@cotal-ai/core";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { authDir, saveSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { Manager } from "../dist/index.js";
import "../../../extensions/connector-claude-code/dist/index.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";
import { launchAgentToStartOpts, materializePersona, writeContinuityAssignment } from "../src/launch.js";
import { seatRecordPath } from "../src/resume.js";

if (process.platform !== "linux") skipSuite("the scripted claude seat runs on the Linux pty runtime");

const here = dirname(fileURLToPath(import.meta.url));
/** The scratch workspace, set inside the `try` below with the rest of the setup so a failing setup step ends as one failing check. */
let root = "";

let passed = 0, failed = 0, skipped = 0;
const check = (label: string, condition: boolean, detail?: unknown): void => {
  console.log(`${condition ? "PASS" : "FAIL"} ${label}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
  if (condition) passed++; else failed++;
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(probe: () => T | undefined | false | Promise<T | undefined | false>, ms: number): Promise<T | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) {
    const value = await probe();
    if (value) return value;
  }
  return undefined;
}
type LogEntry = { seat?: string; pid?: number; at?: number; argv?: string[]; hook?: string; reply?: string; channel?: unknown; mcpStart?: boolean };
/** What one log line is, as a word from a closed set: the two hook names the checks read are shown, anything else is "other". */
const kindOf = (e: LogEntry): string => {
  if (e.argv) return "argv";
  if (e.channel !== undefined) return "channel";
  return e.hook === "SessionStart" || e.hook === "UserPromptSubmit" ? e.hook : "other";
};
/** A thrown value as a word from a fixed list, so no error text or constructor name reaches the output. */
const errorCategory = (error: unknown): "assertion" | "timeout" | "parse" | "other" | "not-an-error" => {
  if (!(error instanceof Error)) return "not-an-error";
  if (error.name === "AssertionError") return "assertion";
  if (error.name === "TimeoutError" || /timed? ?out/i.test(error.message)) return "timeout";
  return error instanceof SyntaxError ? "parse" : "other";
};
/** What the log holds, with no content: how many lines of each kind and how many carry `marker`. */
const shape = (entries: readonly LogEntry[], marker: string) => {
  const kinds: Record<string, number> = {};
  for (const e of entries) kinds[kindOf(e)] = (kinds[kindOf(e)] ?? 0) + 1;
  const carrying = entries.filter((e) => (e.reply ?? (e.channel !== undefined ? JSON.stringify(e.channel) : "")).includes(marker)).length;
  return { entries: entries.length, kinds, carryingMarker: carrying };
};
/** The log's complete lines only: a line still being written waits for the next read. */
const logEntries = (): LogEntry[] => {
  const path = join(root, "claude-log.jsonl");
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogEntry);
};
const flagOf = (argv: readonly string[] | undefined, name: string): string | undefined => {
  const at = argv?.indexOf(name) ?? -1;
  return at < 0 ? undefined : argv?.[at + 1];
};

/** Record real verifier processes launched by the Manager during one awaited operation. */
async function observeTranscriptWorkers<T>(run: () => Promise<T>): Promise<{ result: T; workers: number }> {
  const prototype = ChildProcess.prototype as typeof ChildProcess.prototype & { spawn(options: SpawnOptions): number };
  const spawn = prototype.spawn;
  let workers = 0;
  prototype.spawn = function (options) {
    const args = (options as SpawnOptions & { args?: string[] }).args;
    const started = spawn.call(this, options);
    if (this.pid && args?.some(arg => arg.endsWith("/dist/saved-copy-worker.cjs"))) workers++;
    return started;
  };
  try { return { result: await run(), workers }; }
  finally { prototype.spawn = spawn; }
}

const space = `claude-sleep-${randomUUID().slice(0, 8)}`;
let startedBroker: Awaited<ReturnType<typeof bootBroker>> | undefined;
let startedManager: Manager | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let peer: CotalEndpoint | undefined;
let provisioner: CotalEndpoint | undefined;
try {
  root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-claude-sleep-")));
  const home = join(root, "home"), profile = join(root, "profile"), bin = join(root, "bin");
  for (const dir of [home, profile, bin, join(root, ".cotal", "agents")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const claude = join(bin, "claude");
  writeFileSync(claude, `#!/bin/sh\nexec "${process.execPath}" "${join(here, "claude-session-proof-seat.mjs")}" "$@"\n`);
  chmodSync(claude, 0o700);
  writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["seat.cjs"] } } }));
  // Default launches use a terminal until the first-run case opens onboarding below.
  writeFileSync(join(profile, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }), { mode: 0o600 });
  for (const seat of ["dozer", "structured-dozer", "structured-guarded", "first-run-dozer", "slow-resume-seat", "stuck-resume-seat", "late-join-seat", "background-terminal", "background-structured", "unused-terminal", "unused-structured", "unused-tasked"])
    writeFileSync(join(root, ".cotal", "agents", `${seat}.md`), `---\nname: ${seat}\nrole: worker\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nClaude seat.\n`);
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: profile, COTAL_HOME: join(root, "cotal-home"), PATH: [bin, process.env.PATH ?? ""].join(delimiter) });
  for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_HOME") delete process.env[key];
  const auth = await createSpaceAuth(space);
  const broker = await bootBroker(auth);
  startedBroker = broker;
  saveSpaceAuth(authDir(root), auth);
  const manager = new Manager({ space, servers: broker.servers, runtime: "pty", workspaceRoot: root });
  startedManager = manager;
  await setupSpaceStreams({ servers: broker.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(root).identity });
  await manager.start();
  provisioner = new CotalEndpoint({ space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "provisioner"), card: { name: "prov", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false });
  provisioner.on("error", () => {});
  await provisioner.start();
  const peerId = newIdentity(), peerUid = mintLifecycleUid();
  const peerCreds = await provisionAgent(provisioner, auth, peerId, { subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], role: "worker", lifecycleUid: peerUid });
  peer = new CotalEndpoint({ space, servers: broker.servers, creds: peerCreds, lifecycleUid: peerUid, card: { id: peerId.id, name: "peer", kind: "agent" }, channels: ["general"], consume: false });
  peer.on("error", () => {});
  await peer.start();

  const structuredName = "structured-dozer";
  const structuredRow = () => peer!.getRoster().find((p) => p.card.name === structuredName);
  const structuredLog = () => logEntries().filter((e) => e.seat === structuredName);
  const structured = await manager.startAgent({ name: structuredName, agent: "claude", events: false, launchOptions: { "seat-mode": "structured" } });
  assert.ok(structured.ok, structured.error);
  assert.ok(await until(() => structuredRow()?.status === "idle", 15_000));
  const structuredSession = flagOf(structuredLog().find((e) => e.argv)?.argv, "--session-id");
  assert.ok(structuredSession);
  await peer.unicastAttributed(structuredRow()!.card.id, "HOLD_STRUCTURED_TURN");
  assert.ok(await until(() => structuredRow()?.status === "working", 10_000));
  const structuredBusy = await manager.sleep(structuredName);
  check("structured sleep names the active Claude turn", !structuredBusy.ok && /Claude turn is active/.test(structuredBusy.error ?? ""), structuredBusy);
  writeFileSync(join(root, "release-structured-turn"), "");
  assert.ok(await until(() => structuredRow()?.status === "idle", 10_000), "structured seat did not settle its active turn");

  // Intercept only the runtime stop. Reaching it proves the real connector accepted quiesce.
  const managed = manager["agents"].get(structuredName)!;
  const handle = managed.handle;
  const project = join(profile, "projects", root.replace(/[^A-Za-z0-9]/g, "-"));
  const setProjectMode = (mode: number) => chmodSync(project, mode);
  setProjectMode(0o777);
  try {
    const refused = await manager.sleep(structuredName);
    const words = refused.error ?? "";
    check("a world-writable Claude project refuses sleep without showing its path or session", !refused.ok && words.startsWith(`${structuredName} cannot sleep now: Claude`) && !words.includes(project) && !words.includes(structuredSession) && handle.status() === "running", refused);
  } finally { setProjectMode(0o700); }
  setProjectMode(0o300);
  let canOpen = false;
  try {
    const fd = openSync(project, "r");
    closeSync(fd);
    canOpen = true;
  } catch { /* The folder is searchable but cannot be opened for the writer check. */ }
  if (!canOpen) {
    try {
      const refused = await manager.sleep(structuredName);
      check("an unreadable Claude project refuses sleep and keeps the original process", !refused.ok && refused.error === `${structuredName} cannot sleep: its Claude project folder could not be checked for other writers` && handle.status() === "running", refused);
    } finally { setProjectMode(0o700); }
  } else {
    setProjectMode(0o700);
    skipped++;
    console.log("NOT RUN unreadable Claude project: this account can open folders without read permission");
  }
  const durable = dmDurable(DEV_OWNER, managed.id, managed.lifecycleUid);
  const observer = newIdentity();
  const observerCreds = await mintCreds(auth, observer, "provisioner");
  const stop = handle.stop;
  const waitForExit = handle.waitForExit!;
  const entriesWith = (marker: string) => structuredLog().filter((e) => e.reply?.includes(marker));
  /** The seat's row can still say idle from before its last mail, so a sleep refused for that turn is asked for again. */
  const sleepAfterTurn = async (): Promise<ControlReply> => {
    for (const end = Date.now() + 10_000; ; await wait(100)) {
      const reply = await manager.sleep(structuredName);
      if (Date.now() > end || !/Claude turn is active/.test(reply.error ?? "")) return reply;
    }
  };
  const sleepWithMailBeforeExit = async (marker: string, abort = false) => {
    let stopping = false;
    let finishStop!: () => void;
    const paused = new Promise<void>((resolve) => { finishStop = resolve; });
    handle.stop = () => { stopping = true; };
    handle.waitForExit = async () => {
      await paused;
      if (abort) throw new Error("fixture withheld stop");
      await waitForExit.call(handle);
    };
    const sleep = sleepAfterTurn();
    try {
      if (!await until(() => stopping, 15_000)) assert.fail(`sleep did not reach stop after quiesce: ${(await sleep).error}`);
      assert.equal(handle.status(), "running");
      const nc = await connect({ servers: broker.servers, authenticator: credsAuthenticator(new TextEncoder().encode(observerCreds)), inboxPrefix: `_INBOX_${observer.id}`, maxReconnectAttempts: 0 });
      try {
        const jsm = await jetstreamManager(nc, { timeout: 2_000 });
        const read = () => jsm.consumers.info(dmStream(space), durable);
        const before = await until(async () => {
          const info = await read();
          return info.num_ack_pending === 0 && info;
        }, 3_000);
        assert.ok(before, "earlier mail was not acknowledged before the probe");
        await peer!.unicastAttributed(structuredRow()!.card.id, marker);
        assert.ok(await until(async () => {
          const info = await read();
          return info.delivered.consumer_seq > before.delivered.consumer_seq && info.num_ack_pending > before.num_ack_pending;
        }, 5_000), "the broker did not dispatch and hold the new mail before the stop");
      } finally { await nc.close(); }
      assert.equal(entriesWith(marker).length, 0, "Claude received mail while quiesced");
    } finally {
      handle.stop = stop;
      handle.waitForExit = waitForExit;
      if (!abort && stopping) stop.call(handle, { graceful: true });
      finishStop();
      await sleep;
    }
    return sleep;
  };
  const rollbackMail = "DM_HELD_UNTIL_STRUCTURED_ROLLBACK";
  const oldProcess = structuredLog().find((e) => e.argv)?.pid;
  const rollback = await sleepWithMailBeforeExit(rollbackMail, true);
  assert.ok(await until(() => entriesWith(rollbackMail).length, 10_000));
  check("when sleep is rolled back, held mail reaches the original structured process once",
    !rollback.ok && /sleep did not complete/.test(rollback.error ?? "") && entriesWith(rollbackMail).length === 1 &&
    entriesWith(rollbackMail)[0]?.pid === oldProcess, rollback);
  assert.ok(await until(() => structuredRow()?.status === "idle", 10_000), `structured seat did not return to idle after rollback: ${structuredRow()?.status}`);

  const beforeExitMail = "DM_BETWEEN_STRUCTURED_QUIESCE_AND_EXIT";
  setProjectMode(0o775);
  const structuredSleep = await sleepWithMailBeforeExit(beforeExitMail);
  const structuredSlept = structuredSleep.data as { sessionId?: string; lifecycleUid?: string } | undefined;
  check("idle structured sleep with a private group records the pinned session", structuredSleep.ok && structuredSlept?.sessionId === structuredSession, structuredSleep);
  assert.ok(await until(() => structuredRow()?.status === "asleep", 10_000));
  await peer.unicastAttributed(structuredRow()!.card.id, "DM_WHILE_STRUCTURED_SLEPT");
  const { result: structuredWake, workers: wakeWorkers } = await observeTranscriptWorkers(() => manager.wake(structuredName));
  const structuredWoken = structuredWake.data as { sessionId?: string; lifecycleUid?: string; conversation?: string } | undefined;
  const resumedLaunch = structuredLog().find((e) => e.argv?.includes("--resume"));
  const structuredTranscript = join(profile, "projects", root.replace(/[^A-Za-z0-9]/g, "-"), `${structuredSession}.jsonl`);
  check("structured wake reopens the exact transcript in the same lifecycle without forking",
    wakeWorkers === 1 && structuredWake.ok && structuredWoken?.conversation === "same" && structuredWoken.sessionId === structuredSession &&
    structuredWoken.lifecycleUid === structuredSlept?.lifecycleUid && flagOf(resumedLaunch?.argv, "--resume") === structuredTranscript &&
    !resumedLaunch?.argv?.includes("--fork-session"), structuredWake);
  const asleepMail = () => structuredLog().filter((e) => e.reply?.includes("DM_WHILE_STRUCTURED_SLEPT"));
  // An unacked copy held by the old process can wait out the durable's 60 s ACK timer.
  assert.ok(await until(() => asleepMail().length > 0 && entriesWith(beforeExitMail).length > 0, 75_000));
  await peer.unicastAttributed(structuredRow()!.card.id, "DM_AFTER_STRUCTURED_WAKE");
  assert.ok(await until(() => structuredLog().some((e) => e.reply?.includes("DM_AFTER_STRUCTURED_WAKE")), 10_000));
  const mailCounts = [entriesWith("HOLD_STRUCTURED_TURN").length, entriesWith(rollbackMail).length, entriesWith(beforeExitMail).length,
    asleepMail().length, entriesWith("DM_AFTER_STRUCTURED_WAKE").length];
  check("mail during quiesce and during sleep reaches the woken process exactly once",
    mailCounts.every((count) => count === 1) && entriesWith(beforeExitMail)[0]?.pid === resumedLaunch?.pid &&
    asleepMail()[0]?.pid === resumedLaunch?.pid, { mailCounts });

  const guardedName = "structured-guarded";
  const guarded = await manager.startAgent({ name: guardedName, agent: "claude", events: false,
    launchOptions: { "seat-mode": "structured", "permission-mode": "default" } });
  assert.ok(guarded.ok, guarded.error);
  const guardedSeat = manager["agents"].get(guardedName)!;
  const guardedEntry = manager["resumeEntryOf"](guardedSeat);
  const refusedOption = manager["inventoryReferenceError"](guardedEntry);
  check("retaining the structured selector leaves other imperative options under the existing guard",
    guardedEntry.launch.seatMode === "structured" && refusedOption === "imperative launch options have no non-secret durable source (permission-mode)", refusedOption);

  const firstRun = "first-run-dozer";
  const onboardingFile = join(profile, ".claude.json");
  writeFileSync(onboardingFile, JSON.stringify({ hasCompletedOnboarding: false }));
  const initial = await manager.startAgent({ name: firstRun, agent: "claude", events: false });
  assert.ok(initial.ok, initial.error);
  const firstRunSeat = manager["agents"].get(firstRun)!;
  assert.equal(firstRunSeat.launch.seatMode, "first-run-structured");
  const firstRunRow = () => peer!.getRoster().find(row => row.card.name === firstRun);
  assert.ok(await until(() => firstRunRow()?.status === "idle", 15_000));
  const firstRunStart = logEntries().filter(entry => entry.seat === structuredName && entry.argv).at(-1);
  const firstRunId = flagOf(firstRunStart?.argv, "--session-id");
  assert.ok(firstRunId);
  assert.ok(firstRunStart?.pid);
  await peer.unicastAttributed(firstRunRow()!.card.id, "FIRST_RUN_BEFORE_SLEEP");
  assert.ok(await until(() => logEntries().some(entry => entry.pid === firstRunStart.pid && entry.reply?.includes("FIRST_RUN_BEFORE_SLEEP")), 15_000));
  assert.ok(await until(() => firstRunRow()?.status === "idle", 15_000));
  const firstSlept = await manager.sleep(firstRun);
  writeFileSync(onboardingFile, JSON.stringify({ hasCompletedOnboarding: true }));
  const firstWoke = firstSlept.ok ? await manager.wake(firstRun) : firstSlept;
  const wokenFirstRun = manager["agents"].get(firstRun);
  const firstRunTranscript = join(project, `${firstRunId}.jsonl`);
  const firstRunResume = logEntries().find(entry => entry.seat === structuredName && flagOf(entry.argv, "--resume") === firstRunTranscript);
  check("first-run Claude sleeps and resumes headless even after onboarding finishes",
    firstSlept.ok && firstWoke.ok && wokenFirstRun?.launch.seatMode === "first-run-structured" && wokenFirstRun.handle.headless === true
    && wokenFirstRun.lifecycleUid === firstRunSeat.lifecycleUid && firstRunResume !== undefined && !firstRunResume.argv?.includes("--fork-session"),
    { slept: firstSlept.ok, woke: firstWoke.ok, mode: wokenFirstRun?.launch.seatMode });
  const exact = { name: "structured_exact", agent: "claude", cwd: root, events: false, continuity: "exact" as const,
    launchOptions: { "seat-mode": "structured" }, subscribe: [], allowSubscribe: [], allowPublish: [], hash: "structured-exact-fixture" };
  const exactSession = randomUUID();
  writeFileSync(join(project, `${exactSession}.jsonl`), `${JSON.stringify({ type: "user", cwd: root, sessionId: exactSession })}\n`, { mode: 0o600 });
  const exactPersona = materializePersona(root, "structured-exact-fixture", exact);
  writeContinuityAssignment(root, { name: exact.name, connector: exact.agent, space, cwd: root, sessionId: exactSession });
  const { result: exactStart, workers: exactWorkers } = await observeTranscriptWorkers(() => manager.startAgent(launchAgentToStartOpts(exact, exactPersona)));
  check("structured exact spawn checks the recorded transcript in a worker", exactStart.ok && exactWorkers === 1, { exactStart, exactWorkers });

  // Give a fresh Manager an open-mesh retained entry; the stand-in placement is after it builds the real spec.
  const retainedManager = new Manager({ space, runtime: "pty", workspaceRoot: root });
  const retainedEntry = { ...guardedEntry, identity: { mode: "open" as const, id: "structured_retained", lifecycleUid: mintLifecycleUid() },
    launch: { ...guardedEntry.launch, unresolvedLaunchOptionKeys: undefined, sessionId: structuredSession } };
  const placement = new Error("fixture stopped after building the retained launch");
  retainedManager["reserveCustody"] = () => undefined;
  retainedManager["spawnCustodied"] = async (_runtime, _name, spec) => {
    discardLaunchArtifacts(spec.artifacts);
    throw placement;
  };
  const { result: preflight, workers: preflightWorkers } = await observeTranscriptWorkers(() => retainedManager["resumePreservedAgent"](retainedEntry, true));
  const { result: materialized, workers: relaunchWorkers } = await observeTranscriptWorkers(() => retainedManager["resumePreservedAgent"](retainedEntry));
  check("structured preserved preflight and relaunch both use worker verification before placement",
    preflight.ok && !materialized.ok && materialized.error?.includes(placement.message) === true && preflightWorkers === 1 && relaunchWorkers === 1,
    { preflight, materialized, preflightWorkers, relaunchWorkers });

  const spawned = await manager.startAgent({ name: "dozer", agent: "claude", events: false });
  check("the Claude Code seat spawns", spawned.ok === true, { ok: spawned.ok === true });
  const seatRow = () => peer!.getRoster().find((p) => p.card.name === "dozer");
  await until(() => seatRow()?.status === "idle", 30_000);
  const firstArgv = logEntries().find((e) => e.seat === "dozer" && e.argv)?.argv;
  const pinned = flagOf(firstArgv, "--session-id");
  await peer.unicastAttributed(seatRow()!.card.id, "WARMUP_BEFORE_SLEEP");
  await until(() => logEntries().some((e) => e.hook === "UserPromptSubmit" && e.reply?.includes("WARMUP_BEFORE_SLEEP")), 20_000);
  await until(() => seatRow()?.status === "idle", 15_000);

  assert.ok(pinned);
  const saved = join(project, `${pinned}.jsonl`);
  renameSync(saved, `${saved}.aside`);
  try {
    const refused = await manager.sleep("dozer");
    check("a seat that has had a turn stays awake while its saved conversation is missing",
      !refused.ok && /no saved Claude conversation to reopen/.test(refused.error ?? "") && manager["agents"].get("dozer")?.handle.status() === "running", refused);
  } finally { renameSync(`${saved}.aside`, saved); }
  const statePath = manager["agents"].get("dozer")?.restart?.sessionStatePath;
  assert.ok(statePath);
  const savedState = readFileSync(statePath, "utf8");
  const otherSession = randomUUID();
  try {
    writeFileSync(statePath, JSON.stringify({ version: 1, status: "running", sessionId: otherSession }));
    const refused = await manager.sleep("dozer", undefined, { now: true });
    const text = refused.error ?? "";
    check("a drifted session refuses Stop and keep without disclosing either conversation ID",
      !refused.ok && text.includes("has moved to another conversation") && !text.includes(pinned) &&
      !text.includes(otherSession) && manager["agents"].get("dozer")?.handle.status() === "running", refused);
  } finally { writeFileSync(statePath, savedState); }

  setProjectMode(0o777);
  try {
    const refused = await manager.sleep("dozer");
    const words = refused.error ?? "";
    check("terminal sleep checks the Claude project before stopping the process",
      !refused.ok && words.startsWith("dozer cannot sleep: its Claude project folder") && !words.includes(project) && !words.includes(pinned)
      && manager["agents"].get("dozer")?.handle.status() === "running", refused);
  } finally { setProjectMode(0o775); }
  const slept = await manager.sleep("dozer");
  const sleptData = slept.data as { sessionId?: string; lifecycleUid?: string } | undefined;
  check("sleep succeeds with the session the launch pinned", slept.ok === true && pinned !== undefined && sleptData?.sessionId === pinned,
    { ok: slept.ok === true, pinned: pinned !== undefined, sameSession: pinned !== undefined && sleptData?.sessionId === pinned });
  await until(() => seatRow()?.status === "asleep", 10_000);
  const sleepingRow = seatRow();
  check("peers read the seat as asleep", sleepingRow?.status === "asleep", { present: sleepingRow !== undefined, asleep: sleepingRow?.status === "asleep" });

  await peer.unicastAttributed(seatRow()!.card.id, "DM_WHILE_CLAUDE_SLEPT");
  const before = logEntries().length;
  const woke = await manager.wake("dozer");
  const wokeData = woke.data as { sessionId?: string; lifecycleUid?: string; conversation?: string } | undefined;
  check("wake succeeds in the same conversation, session and lifecycle",
    woke.ok === true && wokeData?.conversation === "same" && wokeData.sessionId === pinned && wokeData.lifecycleUid === sleptData?.lifecycleUid,
    { ok: woke.ok === true, sameConversation: wokeData?.conversation === "same", sameSession: wokeData?.sessionId === pinned, sameLifecycle: wokeData?.lifecycleUid === sleptData?.lifecycleUid });

  const woken = logEntries().slice(before).find((e) => e.seat === "dozer" && e.argv?.includes("--resume"));
  const wokenArgv = woken?.argv;
  const transcript = join(profile, "projects", root.replace(/[^A-Za-z0-9]/g, "-"), `${pinned}.jsonl`);
  check("the woken launch resumes the same transcript by path and does not fork",
    flagOf(wokenArgv, "--resume") === transcript && !(wokenArgv ?? []).includes("--fork-session") && !(wokenArgv ?? []).includes("--session-id"),
    { launched: wokenArgv !== undefined, resumesTranscript: flagOf(wokenArgv, "--resume") === transcript, forks: (wokenArgv ?? []).includes("--fork-session"), pinsSession: (wokenArgv ?? []).includes("--session-id") });
  // Only the relaunched program counts: a seat that never slept would take the same message itself. The
  // message waits for the turn its wake starts, because a session start begins none.
  const relayed = woken === undefined ? undefined : await until(() => logEntries().find((e) =>
    e.pid === woken.pid && e.reply?.includes("DM_WHILE_CLAUDE_SLEPT")), 30_000);
  check("the message sent while the seat slept starts a turn of the relaunched program", relayed?.hook === "UserPromptSubmit",
    { woken: woken !== undefined, carriedBy: relayed === undefined ? "none" : kindOf(relayed), ...shape(logEntries(), "DM_WHILE_CLAUDE_SLEPT") });
  // The Manager appends the notice to the woken seat's persona, which Claude Code receives as the
  // system-prompt file its argv names; the seat is running, so the launch's file is still there.
  const promptFile = flagOf(wokenArgv, "--append-system-prompt-file");
  const prompt = promptFile !== undefined && existsSync(promptFile) ? readFileSync(promptFile, "utf8") : "";
  check("the woken seat's system prompt carries the asleep notice", /You were asleep from \S+ to \S+\./.test(prompt),
    { namedFile: promptFile !== undefined, fileRead: prompt !== "", notice: /You were asleep from \S+ to \S+\./.test(prompt) });


  // A slow host: the woken program starts its session 19 s after it begins, past 15 s and inside the
  // one readiness budget the wake started with (the Manager's 30 s default for Claude Code).
  const rowOf = (name: string) => peer!.getRoster().find((p) => p.card.name === name);
  /** Spawn a seat, give it one turn so it has a conversation, and put it to sleep. */
  const asleep = async (name: string): Promise<boolean> => {
    const started = await manager.startAgent({ name, agent: "claude", events: false });
    if (!started.ok || !(await until(() => rowOf(name)?.status === "idle", 30_000))) return false;
    await peer!.unicastAttributed(rowOf(name)!.card.id, `TURN_${name}`);
    if (!(await until(() => logEntries().some((e) => e.seat === name && e.hook === "UserPromptSubmit"), 20_000))) return false;
    if (!(await until(() => rowOf(name)?.status === "idle", 15_000))) return false;
    return (await manager.sleep(name)).ok === true;
  };
  /** Wake a seat and read its woken launch: when it began, and when its SessionStart fired, if it did. */
  const wakeTimed = async (name: string) => {
    const before = logEntries().length;
    // A ceiling well past any readiness window, so a wake that never ends grades red here instead of
    // hanging the suite.
    const woke: ControlReply = await Promise.race([manager.wake(name), wait(120_000).then((): ControlReply => ({ ok: false, error: "the wake did not end within 120 s" }))]);
    const endedAt = Date.now();
    const launch = logEntries().slice(before).find((e) => e.seat === name && e.argv?.includes("--resume"));
    // The scripted seat logs SessionStart only once its hook relay has returned, which can be after the
    // Manager saw the session and ended the wake. A woken seat's entry is waited for; a refused one's
    // is read as it stands.
    const findStart = () => launch && logEntries().find((e) => e.pid === launch.pid && e.hook === "SessionStart");
    const sessionStart = woke.ok === true ? await until(findStart, 10_000) : findStart();
    const launches = logEntries().slice(before).filter((e) => e.seat === name && e.argv).length;
    return { woke, launch, sessionStart, launches, endedAt };
  };
  const slowReady = await asleep("slow-resume-seat");
  const slow = slowReady ? await wakeTimed("slow-resume-seat") : undefined;
  const slowData = slow?.woke.ok === true ? slow.woke.data as { conversation?: string } | undefined : undefined;
  const slowLate = slow?.launch?.at !== undefined && slow.sessionStart?.at !== undefined ? slow.sessionStart.at - slow.launch.at : undefined;
  const slowShown = { ready: slowReady, woke: slow?.woke.ok === true, same: slowData?.conversation === "same", sessionStartAfterMs: slowLate ?? null };
  console.log(`INFO slow wake ${JSON.stringify(slowShown)}`);
  check("a woken seat whose session starts after 15 s, inside the readiness budget the wake started with, wakes in the same conversation",
    slow !== undefined && slow.woke.ok === true && slowData?.conversation === "same" && slowLate !== undefined && slowLate > 15_000 && slowLate < 30_000, slowShown);

  // A host slow to join and slow to open its session: the woken program launches its MCP server 20 s
  // after it begins, inside the readiness budget, and starts its session 12 s after that launch, past
  // the budget's end but inside 15 s of the join that follows the launch. The session proof keeps that
  // 15 s.
  const lateReady = await asleep("late-join-seat");
  const late = lateReady ? await wakeTimed("late-join-seat") : undefined;
  const lateData = late?.woke.ok === true ? late.woke.data as { conversation?: string } | undefined : undefined;
  // The seat logs when it launches its MCP server; joining the mesh follows that launch, so this is the
  // MCP server's launch time, an upper bound on how early the seat could have joined.
  const mcpLaunchedAt = late?.launch && logEntries().find((e) => e.pid === late.launch!.pid && e.mcpStart)?.at;
  const lateMcp = mcpLaunchedAt !== undefined && late?.launch?.at !== undefined ? mcpLaunchedAt - late.launch.at : undefined;
  const lateSession = late?.launch?.at !== undefined && late.sessionStart?.at !== undefined ? late.sessionStart.at - late.launch.at : undefined;
  const lateShown = { ready: lateReady, woke: late?.woke.ok === true, same: lateData?.conversation === "same", mcpLaunchedAfterMs: lateMcp ?? null, sessionStartAfterMs: lateSession ?? null };
  console.log(`INFO late join wake ${JSON.stringify(lateShown)}`);
  check("a woken seat that launches its MCP server late and starts its session within 15 s of that wakes in the same conversation",
    late !== undefined && late.woke.ok === true && lateData?.conversation === "same" && lateMcp !== undefined && lateMcp < 30_000
      && lateSession !== undefined && lateSession > 30_000 && mcpLaunchedAt !== undefined && late.sessionStart!.at! - mcpLaunchedAt < 15_000, lateShown);

  // Control: a woken program that never starts its session. The wake must still end, refused, with
  // the seat asleep and its woken program gone: a bound, never a wait for ever.
  const stuckReady = await asleep("stuck-resume-seat");
  const stuckAt = Date.now();
  const stuck = stuckReady ? await wakeTimed("stuck-resume-seat") : undefined;
  const stuckMs = Date.now() - stuckAt;
  const stuckGone = stuck?.launch?.pid !== undefined && !existsSync(`/proc/${stuck.launch.pid}`);
  const stuckAsleep = stuck !== undefined && await until(() => rowOf("stuck-resume-seat")?.status === "asleep", 15_000) === true;
  // The woken program joins within a few seconds, so the proof's deadline is the readiness budget's
  // end, 30 s after the launch; the refusal then waits only for the failed program's exit proof (at
  // most 10 s).
  const stuckFromLaunch = stuck?.launch?.at !== undefined ? stuck.endedAt - stuck.launch.at : undefined;
  const stuckRefusedAsleep = stuck !== undefined && stuck.woke.ok === false && /stays asleep/.test(stuck.woke.error ?? "");
  const stuckShown = { ready: stuckReady, refusedAsleep: stuckRefusedAsleep, asleep: stuckAsleep, gone: stuckGone, launches: stuck?.launches ?? 0, elapsedMs: stuckMs, fromLaunchMs: stuckFromLaunch ?? null };
  console.log(`INFO stuck wake ${JSON.stringify(stuckShown)}`);
  check("control: a woken seat whose session never starts is refused, stays asleep, and its woken program is gone",
    stuckRefusedAsleep && stuckAsleep && stuckGone, stuckShown);
  check("control: that refusal comes no later than 40 s after the woken program began (its 30 s budget and a 10 s exit proof)",
    stuckFromLaunch !== undefined && stuckFromLaunch <= 40_000, { fromLaunchMs: stuckFromLaunch ?? null, elapsedMs: stuckMs });

  // Claude Code shortens the name it makes from a path this long, so the connector doesn't guess where the conversation lies.
  const far = join(root, "f".repeat(229 - root.length)), farLog = join(far, "claude-log.jsonl");
  mkdirSync(far, { recursive: true, mode: 0o700 });
  writeFileSync(join(far, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["seat.cjs"] } } }));
  writeFileSync(join(root, ".cotal", "agents", "far-dozer.md"), "---\nname: far-dozer\nrole: worker\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nClaude seat.\n");
  const away = await manager.startAgent({ name: "far-dozer", agent: "claude", events: false, cwd: far });
  assert.ok(away.ok, away.error);
  assert.ok(await until(() => rowOf("far-dozer")?.status === "idle", 30_000));
  await peer.unicastAttributed(rowOf("far-dozer")!.card.id, "TURN_FAR_AWAY");
  assert.ok(await until(() => existsSync(farLog) && readFileSync(farLog, "utf8").includes('"hook":"Stop"'), 20_000));
  assert.ok(await until(() => rowOf("far-dozer")?.status === "idle", 15_000));
  const unfound = await manager.sleep("far-dozer");
  check("an agent whose conversation a wake would not find keeps running, and the answer says why",
    !unfound.ok && /more than 200 characters/.test(unfound.error ?? "") && !unfound.error!.includes(far) && manager["agents"].get("far-dozer")?.handle.status() === "running",
    { slept: unfound.ok, wakes: unfound.ok ? (await manager.wake("far-dozer")).ok : undefined });

  for (const [name, launchOptions] of [["unused-terminal", undefined], ["unused-structured", { "seat-mode": "structured" }]] as const) {
    const logName = launchOptions ? "structured-dozer" : name;
    const started = await manager.startAgent({ name, agent: "claude", events: false, ...(launchOptions ? { launchOptions } : {}) });
    assert.ok(started.ok, started.error);
    assert.ok(await until(() => rowOf(name)?.status === "idle", 30_000));
    const { lifecycleUid } = manager["agents"].get(name)!, first = flagOf(logEntries().filter((e) => e.argv && e.seat === logName).at(-1)?.argv, "--session-id");
    assert.ok(first);
    const asked = await manager.sleep(name, undefined, { check: true });
    const at = logEntries().length, asleep = await manager.sleep(name, undefined, launchOptions ? { now: true } : undefined);
    check(`${name}: a seat that has had no turn sleeps, and a check says so first`, asked.ok && asleep.ok && rowOf(name) !== undefined && !existsSync(join(project, `${first}.jsonl`)), { asked, asleep });
    if (!asleep.ok) continue;
    assert.ok(await until(() => rowOf(name)?.status === "asleep", 10_000));
    await peer.unicastAttributed(rowOf(name)!.card.id, `MAIL_FOR_${name}`);
    const again = await manager.wake(name), data = again.data as { conversation?: string; sessionId?: string; lifecycleUid?: string } | undefined;
    const argv = logEntries().slice(at).find((e) => e.argv && e.seat === logName)?.argv;
    check(`${name}: its wake begins another conversation under the same lifecycle`, again.ok && data?.conversation === "fresh" && data.lifecycleUid === lifecycleUid &&
      flagOf(argv, "--resume") === undefined && flagOf(argv, "--session-id") === data.sessionId && data.sessionId !== first, { again, argv: argv?.filter((arg) => arg.startsWith("--")) });
    check(`${name}: the message sent while it slept reaches the woken conversation`,
      await until(() => logEntries().slice(at).some((e) => e.reply?.includes(`MAIL_FOR_${name}`)), 30_000) === true, shape(logEntries().slice(at), `MAIL_FOR_${name}`));
    assert.ok(await until(() => rowOf(name)?.status === "idle" && existsSync(join(project, `${data?.sessionId}.jsonl`)), 15_000));
    let second = await manager.sleep(name);
    for (const end = Date.now() + 10_000; /Claude turn is active|preparing its next turn/.test(second.error ?? "") && Date.now() < end; await wait(100)) second = await manager.sleep(name);
    const secondWake = second.ok ? await manager.wake(name) : undefined;
    check(`${name}: after that turn it sleeps and wakes in the conversation it now has`, second.ok &&
      (secondWake?.data as { conversation?: string; sessionId?: string } | undefined)?.conversation === "same" && (secondWake?.data as { sessionId?: string }).sessionId === data?.sessionId, { second, secondWake });
  }
  const tasked = await manager.startAgent({ name: "unused-tasked", agent: "claude", events: false, prompt: "TASK_NOT_BEGUN" });
  assert.ok(tasked.ok, tasked.error);
  assert.ok(await until(() => rowOf("unused-tasked")?.status === "idle", 30_000));
  const owed = await manager.sleep("unused-tasked");
  check("a seat whose start's task has not begun stays awake", !owed.ok && /no saved Claude conversation to reopen/.test(owed.error ?? "") && manager["agents"].get("unused-tasked")?.handle.status() === "running", owed);

  /** Start a seat and answer how to give it a turn, ask it to sleep, and read what a check must not change. */
  const backgroundSeat = async (name: string, launchOptions?: Record<string, string>) => {
    const started = await manager.startAgent({ name, agent: "claude", events: false, ...(launchOptions ? { launchOptions } : {}) });
    assert.ok(started.ok, started.error);
    assert.ok(await until(() => rowOf(name)?.status === "idle", 30_000));
    const turn = async (text: string) => {
      await peer!.unicastAttributed(rowOf(name)!.card.id, text);
      assert.ok(await until(() => {
        const entries = logEntries(), at = entries.findIndex((e) => e.reply?.includes(text));
        return at >= 0 && (launchOptions !== undefined || entries.slice(at).some((e) => e.seat === name && (e.hook === "Stop" || e.hook === "interrupted")));
      }, 20_000), `${name} did not finish its turn`);
      assert.ok(await until(() => rowOf(name)?.status === "idle", 15_000));
    };
    /** The row can still say idle from before the turn, so an answer that names that turn is asked for again. */
    const sleep = async (opts?: { now?: true; check?: true }): Promise<ControlReply> => {
      for (const end = Date.now() + 10_000; ; await wait(100)) {
        const reply = await manager.sleep(name, undefined, opts);
        if (Date.now() > end || !/Claude turn is active|preparing its next turn/.test(reply.error ?? "")) return reply;
      }
    };
    const seat = manager["agents"].get(name)!, record = seatRecordPath(root, space, name);
    const state = () => JSON.stringify([manager["agents"].get(name) === seat, seat.handle.pid, seat.handle.status(), rowOf(name)?.card.id, rowOf(name)?.status,
      existsSync(record) ? readFileSync(record, "utf8") : null]);
    const answers = (reply: ControlReply, background: string) => reply.ok && JSON.stringify(reply.data) ===
      JSON.stringify({ name, lifecycleUid: seat.lifecycleUid, check: { background, terminals: 0 } });
    return { turn, sleep, state, answers };
  };
  const heldText = (name: string, work: string) => `${name} has a background ${work} running. It can sleep when that has ended; \`cotal sleep ${name} --now\` ends it.`;
  const refusedWith = (reply: ControlReply, error: string) => !reply.ok && reply.code === "LIFECYCLE_BLOCKED" && reply.outcome === "not-executed" && reply.error === error;

  const terminalName = "background-terminal", reports = (work: object) => writeFileSync(join(root, `${terminalName}.json`), JSON.stringify(work));
  const terminal = await backgroundSeat(terminalName);
  const command = { id: "b1", type: "shell", status: "running", description: "PRIVATE_DESCRIPTION", command: "PRIVATE_COMMAND" };
  const once = { id: "c1", schedule: "0 9 * * *", recurring: false, prompt: "PRIVATE_PROMPT" };
  reports({ background_tasks: [command], session_crons: [] });
  await terminal.turn("TURN_WITH_COMMAND");
  const beforeHeld = terminal.state();
  const heldCheck = await terminal.sleep({ check: true });
  check("a check on an agent with a running background command answers as plain sleep does", refusedWith(heldCheck, heldText(terminalName, "command")), heldCheck);
  const held = await terminal.sleep();
  check("plain sleep refuses while a background command runs, and the agent keeps running", refusedWith(held, heldText(terminalName, "command")) && terminal.state() === beforeHeld, held);
  reports({ background_tasks: [{ ...command, type: "subagent" }], session_crons: [] });
  await terminal.turn("TURN_WITH_TASK");
  const heldTask = await terminal.sleep({ check: true });
  check("other work outside a turn is named as a task", refusedWith(heldTask, heldText(terminalName, "task")), heldTask);
  reports({ background_tasks: [], session_crons: [once] });
  await terminal.turn("TURN_WITH_WAKE_UP");
  const heldWakeUp = await terminal.sleep();
  check("plain sleep refuses while a wake-up is scheduled that fires once", refusedWith(heldWakeUp,
    `${terminalName} has a scheduled wake-up, and sleep can drop it. It can sleep when that has run; \`cotal sleep ${terminalName} --now\` puts it to sleep now.`), heldWakeUp);
  reports({ background_tasks: [], session_crons: [{ ...once, recurring: true }] });
  await terminal.turn("TURN_WITH_SCHEDULE");
  const heldSchedule = await terminal.sleep();
  check("plain sleep refuses while a repeating wake-up is scheduled and Claude Code's version is not known", refusedWith(heldSchedule,
    `${terminalName} has a repeating wake-up scheduled, and sleep can drop it. \`cotal sleep ${terminalName} --now\` puts it to sleep now.`), heldSchedule);
  reports({ background_tasks: [], session_crons: [] });
  await terminal.turn("TURN_WITH_NOTHING");
  const beforeCheck = terminal.state();
  const free = await terminal.sleep({ check: true });
  check("a check says that nothing runs outside a turn", terminal.answers(free, "none"), free);
  reports({});
  await terminal.turn("TURN_AFTER_CHECK");
  const unsaid = await terminal.sleep({ check: true });
  check("the checked agent is as it was and took the next message; a turn end that reports no work leaves it unknown",
    terminal.state() === beforeCheck && terminal.answers(unsaid, "unknown"), { unsaid, same: terminal.state() === beforeCheck });
  reports({ interrupted: true });
  await terminal.turn("TURN_A_PERSON_STOPS");
  const afterInterrupt = await terminal.sleep({ check: true });
  check("an agent whose turn a person interrupted can sleep, and work of that turn is not known", terminal.answers(afterInterrupt, "unknown"), afterInterrupt);
  reports({ background_tasks: [command], session_crons: [once] });
  await terminal.turn("TURN_BEFORE_NOW");
  reports({ interrupted: true });
  await terminal.turn("TURN_STOPPED_WHILE_A_COMMAND_RUNS");
  const stillHeld = await terminal.sleep({ check: true });
  check("a command from before the interrupted turn still holds sleep", refusedWith(stillHeld, heldText(terminalName, "command")), stillHeld);
  const forced = await terminal.sleep({ now: true });
  const asleepCheck = await manager.sleep(terminalName, undefined, { check: true });
  check("sleep with now goes ahead with a running background command, and a check then says that the agent is asleep",
    forced.ok && refusedWith(asleepCheck, `${terminalName} is asleep already`), { forced, asleepCheck });

  const structuredBackground = "background-structured";
  const headless = await backgroundSeat(structuredBackground, { "seat-mode": "structured" });
  await headless.turn("START_STRUCTURED_TASK");
  const headlessCheck = await headless.sleep({ check: true }), headlessHeld = await headless.sleep();
  check("an agent without a terminal refuses plain sleep while its background command runs, and a check says the same",
    refusedWith(headlessHeld, heldText(structuredBackground, "command")) && refusedWith(headlessCheck, headlessHeld.error!), { headlessCheck, headlessHeld });
  await headless.turn("END_STRUCTURED_TASK");
  const headlessState = headless.state(), headlessFree = await headless.sleep({ check: true });
  check("once that has ended a check says so and leaves the agent as it was", headless.answers(headlessFree, "none") && headless.state() === headlessState, headlessFree);
  const both = await manager.sleep(structuredBackground, undefined, { now: true, check: true });
  check("a check can't be combined with now", !both.ok && both.code === "BAD_REQUEST" && both.outcome === "not-executed" && headless.state() === headlessState, both);
  const said = JSON.stringify([heldCheck, held, heldTask, heldWakeUp, heldSchedule, free, unsaid, forced]);
  check("no answer carries the command, its description or the prompt of the wake-up", !/PRIVATE_/.test(said), said);

  type Stop = (args: Record<string, unknown>, caller: string, admin: boolean) => Promise<{ ok: boolean; error?: string }>;
  const stopped = await (manager as unknown as { opStop: Stop }).opStop({ name: "dozer", graceful: true }, "operator", true);
  check("the woken seat stops cleanly", stopped.ok === true, { ok: stopped.ok === true });
} catch (error) {
  check("scenario threw", false, { errorCategory: errorCategory(error), assertion: error instanceof assert.AssertionError ? error.message : undefined });
} finally {
  await peer?.stop().catch(() => {});
  await provisioner?.stop().catch(() => {});
  try { await startedManager?.stop({ withAgents: true }); } catch { /* not started */ }
  try { await delivery?.stop(); } catch { /* not started */ }
  try { await startedBroker?.stop(); } catch { /* not started */ }
  if (root) rmSync(root, { recursive: true, force: true });
}

const EXPECTED_CHECKS = 50 - skipped;
if (passed + failed !== EXPECTED_CHECKS) {
  console.log(`SUITE INCOMPLETE: ran ${passed + failed} of ${EXPECTED_CHECKS} checks`);
  failed++;
}
console.log(`claude-sleep-wake.smoke: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
