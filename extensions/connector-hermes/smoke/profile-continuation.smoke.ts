import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { controlCall, discardLaunchArtifacts, mintLifecycleUid, type LaunchOpts } from "@cotal-ai/core";
import { CommandRefused, controlEndpoint, OptionRefused, startControlServer, type AgentConfig, type InboxItem, type InboxScope, type MeshAgent } from "@cotal-ai/connector-core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { startBridgeServer } from "../src/bridge.js";
import { hermesCommands } from "../src/commands.js";
import { hermesConnector } from "../src/extension.js";
import { profileControl } from "../src/profile-control.js";
import { profileHost, recordedGatewayExited, terminalGroup } from "../src/profile-process.js";
import { durableHermesHome } from "../src/seat-home.js";
import { openBridge } from "./bridge-open.js";

if (process.platform !== "linux" && process.platform !== "darwin") skipSuite("managed Hermes profiles need Linux or macOS");
const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "hcs-"));
const artifacts: string[] = [];

/** Where the profile of a managed launch lives, and the record in it that outlives a stop. */
function profileOf({ space, name }: LaunchOpts) {
  const { home } = durableHermesHome(root, space, name);
  return { home, statePath: join(home, "cotal-profile-session.json") };
}

async function until<T>(probe: () => T | undefined): Promise<T> {
  for (const end = Date.now() + 10_000; Date.now() < end; await sleep(20)) {
    const value = probe();
    if (value !== undefined) return value;
  }
  throw new Error("timed out waiting for the Hermes fixture");
}

async function stop(child: ChildProcess, exited: Promise<unknown>) {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  await exited;
}

function launchFixture(opts: LaunchOpts, ownGroup = false) {
  const spec = hermesConnector.buildLaunch(opts);
  artifacts.push(...(spec.artifacts ?? []));
  const child = spawn(spec.command, spec.args, { cwd: root, env: spec.env, stdio: ["ignore", "pipe", "pipe"], detached: ownGroup });
  let output = "";
  child.stdout!.on("data", (data) => { output += String(data); });
  child.stderr!.on("data", (data) => { output += String(data); });
  const exited = once(child, "close");
  return { spec, child, exited, get output() { return output; } };
}

async function profileSmoke() {
  // The fake uv probes as an admitted Hermes version, then stays alive like the actual gateway.
  // It never subscribes, so the launcher's MeshAgent never opens a network connection.
  const uv = join(root, "uv");
  writeFileSync(uv, `#!${process.execPath}\nimport('node:fs').then(fs => {
    if (process.argv.includes('-c')) { console.log('0.19.0'); if (fs.existsSync(process.argv[1] + '-vanish')) fs.unlinkSync(process.argv[1]); return; }
    const home = process.env.HERMES_HOME;
    if (process.argv.includes('fork')) {
      const marker = {source: process.argv.at(-2), fork: 'native-fork', messages: 1, title: null, transcriptSha256: 'a'.repeat(64), created: true};
      fs.writeFileSync(home + '/cotal-resume.json', JSON.stringify(marker), {mode: 384});
      console.log(JSON.stringify(marker));
      return;
    }
    fs.writeFileSync(home + '/.env', 'OPENAI_API_KEY=fixture');
    fs.writeFileSync(home + '/auth.json', '{"api_key":"fixture"}');
    fs.writeFileSync(home + '/gateway-ready', '');
    const leaveGateway = async () => {
      const { spawn } = await import('node:child_process');
      const gateway = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {stdio: 'ignore'});
      gateway.once('spawn', () => process.exit(0));
    };
    process.on('SIGTERM', () => fs.existsSync(home + '/start-on-stop') ? void leaveGateway() : process.exit(0));
    setInterval(() => {
      if (!fs.existsSync(home + '/exit-uv')) return;
      fs.unlinkSync(home + '/exit-uv');
      void leaveGateway();
    }, 20);
  });\n`, { mode: 0o700 });
  const base = { space: "profile-smoke", name: "seat", workspaceRoot: root, cwd: root, model: "smoke", events: false,
    lifecycleUid: mintLifecycleUid(), resolvedBinaries: { uv } } satisfies LaunchOpts;
  const first = launchFixture(base);
  const { home, statePath } = profileOf(base);
  const checkpoint = first.spec.sessionStatePath!;
  const ready = join(home, "gateway-ready");
  const processPath = join(dirname(dirname(home)), "cotal-gateway-process.json");
  const readId = (): string => JSON.parse(readFileSync(statePath, "utf8")).sessionId;
  let id: string;
  try {
    await until(() => existsSync(ready) ? true : undefined).catch(() => { throw new Error(first.output); });
    id = readId();
    check("a managed launch binds a private workspace profile before any turn", statePath.startsWith(root) && /^hcs1_[\w-]{24}$/.test(id) &&
      (statSync(home).mode & 0o777) === 0o700 && (statSync(statePath).mode & 0o777) === 0o600);
    check("the Manager's checkpoint is a private file beside the profile with the same conversation", dirname(checkpoint) === dirname(dirname(dirname(home))) &&
      JSON.parse(readFileSync(checkpoint, "utf8")).sessionId === id && (statSync(checkpoint).mode & 0o777) === 0o600);
    const competing = launchFixture({ ...base, lifecycleUid: mintLifecycleUid() });
    try { await until(() => competing.child.exitCode ?? undefined); } finally { await stop(competing.child, competing.exited); }
    check("a fresh launch cannot replace a live same-name profile", /cannot prove.*launcher.*exited/.test(competing.output) && readId() === id);
    mkdirSync(join(home, "sessions"), { recursive: true });
    writeFileSync(join(home, "state.db"), "all-chat history");
    writeFileSync(join(home, "state.db-wal"), "committed WAL");
    writeFileSync(join(home, "sessions", "sessions.json"), "chat-key index");
  } finally { await stop(first.child, first.exited); }
  const sessionFiles = ["state.db", "state.db-wal", "sessions/sessions.json"];
  check("stop keeps both parts of the store and removes generated files and credentials", readId() === id &&
    sessionFiles.every((name) => existsSync(join(home, name))) &&
    [".env", "auth.json", "config.yaml", "plugins", "gateway-ready"].every((name) => !existsSync(join(home, name))));

  const stoppedProof = readFileSync(processPath);
  const stopped = JSON.parse(stoppedProof.toString()) as ReturnType<typeof profileHost>;
  writeFileSync(processPath, JSON.stringify({ ...stopped, process: "starting" }));
  const unproved = launchFixture({ ...base, lifecycleUid: mintLifecycleUid() });
  try {
    await until(() => unproved.child.exitCode ?? undefined);
    await unproved.exited;
    check("a missing gateway exit proof blocks replacement without altering the store", /cannot prove the previous gateway exited/.test(unproved.output) && readId() === id);
  } finally {
    await stop(unproved.child, unproved.exited);
    writeFileSync(processPath, stoppedProof);
  }
  const earlierBoot = stopped.boot === "11111111-1111-1111-1111-111111111111"
    ? "22222222-2222-2222-2222-222222222222" : "11111111-1111-1111-1111-111111111111";
  const occupiedPid = { pid: process.pid, start: "previous boot" };
  const prior = { ...stopped, boot: earlierBoot, process: { ...occupiedPid, group: occupiedPid } };
  const current = profileHost();
  check("a later boot of the same host proves exit even when the PID is occupied", recordedGatewayExited(prior, current));
  const foreignHost = `${current.host[0] === "f" ? "0" : "f"}${current.host.slice(1)}`;
  check("a different host cannot prove gateway exit", !recordedGatewayExited({ ...prior, host: foreignHost }, current));

  for (const key of ["reopenSession", "continueSession"] as const) {
    // A stop ends with the Manager removing its checkpoint. The profile alone must open the conversation again.
    rmSync(checkpoint);
    assert.throws(() => hermesConnector.buildLaunch({ ...base, [key]: `hcs1_${"b".repeat(24)}` }), /does not match/);
    const next = launchFixture({ ...base, [key]: id, model: "next-model" });
    try {
      await until(() => existsSync(ready) ? true : undefined).catch(() => { throw new Error(next.output); });
      check(`${key} keeps the whole store and rewrites launch config`, readId() === id && JSON.parse(readFileSync(checkpoint, "utf8")).sessionId === id &&
        sessionFiles.every((name) => existsSync(join(home, name))) && readFileSync(join(home, "config.yaml"), "utf8").includes("next-model"));
    } finally { await stop(next.child, next.exited); }
  }

  for (const modes of [{ resume: "fork", reopenSession: id }, { resume: "fork", continueSession: id }, { reopenSession: id, continueSession: id }])
    assert.throws(() => hermesConnector.buildLaunch({ ...base, ...modes }), /mutually exclusive/);
  const fresh = launchFixture({ ...base, lifecycleUid: mintLifecycleUid() });
  try {
    await until(() => existsSync(ready) ? true : undefined).catch(() => { throw new Error(fresh.output); });
    check("a fresh same-name launch gets a new id and no earlier chats", readId() !== id && sessionFiles.every((name) => !existsSync(join(home, name))));
  } finally { await stop(fresh.child, fresh.exited); }
  await forceStopSmoke(base, home, processPath);
  for (const key of ["reopenSession", "continueSession"] as const)
    assert.throws(() => hermesConnector.buildLaunch({ ...base, [key]: id }), /missing or unreadable/);
  check("both exact modes and all incompatible pairs refuse without replacing the profile", !existsSync(statePath));

  const fork = launchFixture({ ...base, resume: "20261225_010101_abcdef" });
  try {
    // The forced stop above left its profile, so the older ready file alone says nothing about this launch.
    await until(() => existsSync(fork.spec.resumeRecordPath!) && existsSync(ready) ? true : undefined).catch(() => { throw new Error(fork.output); });
    check("a native fork uses the private workspace profile", dirname(fork.spec.resumeRecordPath!) === home &&
      basename(fork.spec.resumeRecordPath!) === "cotal-resume.json" && existsSync(fork.spec.resumeRecordPath!));
  } finally { await stop(fork.child, fork.exited); }
  check("stopping keeps the fork's provenance", existsSync(fork.spec.resumeRecordPath!));
  await orphanedGatewaySmoke({ ...base, name: "orphan-check", lifecycleUid: mintLifecycleUid() });
  await orphanedGatewaySmoke({ ...base, name: "late-gateway", lifecycleUid: mintLifecycleUid() }, true);
  await earlyStopSmoke({ ...base, name: "early-stop", lifecycleUid: mintLifecycleUid() });
  await failedStartSmoke({ ...base, name: "failed-start", lifecycleUid: mintLifecycleUid() }, uv);
}

async function failedStartSmoke(base: LaunchOpts, uv: string): Promise<void> {
  const text = readFileSync(uv, "utf8");
  writeFileSync(`${uv}-vanish`, "");
  const failed = launchFixture(base);
  const { home, statePath } = profileOf(base);
  await failed.exited;
  rmSync(`${uv}-vanish`);
  writeFileSync(uv, text, { mode: 0o700 });
  const { process: left } = JSON.parse(readFileSync(join(dirname(dirname(home)), "cotal-gateway-process.json"), "utf8"));
  check("a gateway that could not be started leaves no record that blocks the profile", /failed to launch hermes gateway/.test(failed.output) && failed.child.exitCode === 1 && left === null, { left, output: failed.output });
  const again = launchFixture({ ...base, reopenSession: JSON.parse(readFileSync(statePath, "utf8")).sessionId });
  try {
    check("and the same profile opens again", await until(() => existsSync(join(home, "gateway-ready")) ? true : undefined));
  } finally { await stop(again.child, again.exited); }
}

async function earlyStopSmoke(base: LaunchOpts): Promise<void> {
  const running = launchFixture(base);
  const { home } = profileOf(base);
  const ended = once(running.child, "exit");
  await until(() => existsSync(join(home, "gateway-ready")) ? true : undefined);
  running.child.kill("SIGTERM");
  await ended;
  const left = JSON.parse(readFileSync(join(dirname(dirname(home)), "cotal-gateway-process.json"), "utf8")).process;
  check("a launcher stopped as soon as its gateway runs ends the gateway and removes its credentials", left === null && !existsSync(join(home, "auth.json")), left);
  if (left === null) await running.exited;
  else if (left.pid) process.kill(left.pid, "SIGKILL");
}

/** uv is gone and its gateway still runs: uv ended by itself, or it started the gateway while the launcher stopped it (`onStop`). */
async function orphanedGatewaySmoke(base: LaunchOpts, onStop = false): Promise<void> {
  const running = launchFixture(base, true);
  const { home, statePath } = profileOf(base);
  const processPath = join(dirname(dirname(home)), "cotal-gateway-process.json");
  const group = running.child.pid!;
  const host = profileHost();
  let record: Record<string, unknown> | undefined;
  try {
    await until(() => existsSync(join(home, "gateway-ready")) ? true : undefined);
    const saved = await until(() => {
      const text = readFileSync(processPath, "utf8");
      return JSON.parse(text).process?.group?.pid === group ? text : undefined;
    });
    record = JSON.parse(saved);
    const uv = record!.process as { pid: number; start: string };
    if (onStop) check("a process of the terminal is known by its number and its start", terminalGroup(group).has(`${uv.pid} ${uv.start}`));
    writeFileSync(join(home, onStop ? "start-on-stop" : "exit-uv"), "");
    if (onStop) running.child.kill("SIGTERM");
    await until(() => running.child.exitCode ?? undefined);
    await running.exited;
    const sessionId = JSON.parse(readFileSync(statePath, "utf8")).sessionId;
    check(`${onStop ? "a gateway started during the stop" : "a self-ended uv"} leaves the live gateway's proof and credentials in place`,
      readFileSync(processPath, "utf8") === saved && existsSync(join(home, "auth.json")) && !recordedGatewayExited(record, host));
    assert.throws(() => hermesConnector.buildLaunch({ ...base, reopenSession: sessionId }), /cannot prove the previous gateway exited/);
  } finally {
    try { process.kill(-group, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    await running.exited;
    if (record) await until(() => recordedGatewayExited(record, host) ? true : undefined);
  }
}

async function forceStopSmoke(base: LaunchOpts, home: string, processPath: string): Promise<void> {
  // Give the stand-in terminal a process group, the way the PTY does. The gateway must inherit it.
  const running = launchFixture({ ...base, lifecycleUid: mintLifecycleUid() }, true);
  const group = running.child.pid!;
  const host = profileHost();
  try {
    await until(() => existsSync(join(home, "gateway-ready")) ? true : undefined);
    const record = await until(() => {
      const state = JSON.parse(readFileSync(processPath, "utf8"));
      return state.process?.group ? state : undefined;
    });
    const sharesGroup = record.process.group.pid === group && record.process.pid !== group;
    check("the managed gateway is in the runtime's process group", sharesGroup);
    if (!sharesGroup) throw new Error("refusing to force-stop the launcher without its gateway in the same group");
    check("a live gateway's recorded execution does not pass exit proof", !recordedGatewayExited(record, host));
    check("same-boot PID and PGID reuse does not make the older gateway live", recordedGatewayExited({ ...record,
      process: { ...record.process, start: "different", group: { ...record.process.group, start: "different" } },
    }, host));
    process.kill(-group, "SIGKILL");
    await running.exited;
    await until(() => recordedGatewayExited(record, host) ? true : undefined);
    check("forced terminal group stop proves gateway exit", true);
    rmSync(join(home, "cotal-profile-session.json"));
  } finally { await stop(running.child, running.exited); }
}

async function sleepSmoke() {
  const endpoint = controlEndpoint("profile-smoke", "seat", artifacts);
  const path = join(dirname(endpoint.path), "bridge.sock");
  let waiting = 0;
  let latched = false;
  let item: InboxItem | undefined;
  const outbound = new Map<string, () => void>();
  const inboxPreview = (scope: InboxScope = "all") => item &&
    (scope === "all" || (scope === "pull-only") === item.historical) ? [item] : [];
  const agent = Object.assign(new EventEmitter(), {
    quiesce() { latched = true; }, async unquiesce() { latched = false; }, quiesceTurnRefusalReason: () => undefined,
    inboxPreview, takeChosen: async (scope: InboxScope) => inboxPreview(scope), answersQuestion: () => false,
    drainInboxDeliveries() { item = undefined; }, hasPendingOptionWrite: false,
    withCorrelation<T>(_correlation: unknown, run: () => T): T { return run(); },
    async dm(_peer: string, text: string) {
      await new Promise<void>((resolve) => outbound.set(text, resolve));
      return { msg: { id: text }, recipient: { id: "peer", name: "peer" }, ack: { duplicate: false } };
    },
  });
  Object.defineProperties(agent, { quiesced: { get: () => latched }, queuedCommands: { get: () => waiting }, prompts: { get: () => ({ waiting }) } });
  const config: AgentConfig = { space: "profile-smoke", name: "seat", kind: "agent", servers: "", tls: false, subscribe: [], allowSubscribe: [], allowPublish: [] };
  const mesh = agent as unknown as MeshAgent;
  const bridge = startBridgeServer(mesh, config, path, endpoint);
  const profile = profileControl(mesh, () => bridge, "profile-id");
  const control = startControlServer(mesh, endpoint, async () => ({}), profile);
  const call = async (op: string, more: object = {}) => JSON.parse(await controlCall(endpoint, { op, ...more }, { timeoutMs: 4_000, maxReplyBytes: 512 }));
  const sleepCheck = async () => (await call("session", { sleep: true })).sleep;
  const send = (socket: ReturnType<typeof connect>, frame: object) => socket.write(`${JSON.stringify(frame)}\n`);
  let socket: ReturnType<typeof connect> | undefined;
  try {
    await once(control, "listening");
    check("quiesce refuses a disconnected bridge", /not connected/.test((await call("quiesce")).reason));
    const client = socket = connect(path);
    await once(client, "connect");
    let turns = 0;
    let idle = false;
    let background: string | undefined;
    let toolFinished = false;
    let holdCheck = false;
    let answerCheck: (() => void) | undefined;
    const asked: string[] = [];
    let buffer = "";
    client.setEncoding("utf8").on("data", (data: string) => {
      buffer += data;
      for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
        const frame = JSON.parse(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        asked.push(frame.t);
        if (frame.t === "sleep_check") {
          const answer = () => send(client, { t: "answer", id: frame.id, ok: true, data: idle ? { idle: true, background } : { reason: "scheduled jobs" } });
          if (holdCheck) answerCheck = answer;
          else answer();
        }
        if (frame.t === "interrupt") send(client, { t: "answer", id: frame.id, ok: true, data: { state: "interrupted" } });
        if (frame.t === "incoming") { turns++; send(client, { t: "delivered", recvKey: frame.msg.recvKey }); }
        if (frame.t === "tool_result" && frame.id === "tool") toolFinished = frame.ok === true && !frame.isError;
      }
    });
    await openBridge(client, endpoint.token);
    send(client, { t: "busy", count: 2 });
    await until(() => bridge.sleepRefusal()?.includes("chat") ? true : undefined);
    check("the authenticated control endpoint reports the profile id", (await call("session")).sessionId === "profile-id");
    check("quiesce refuses active chats", /chat has a turn/.test((await call("quiesce")).reason));
    send(client, { t: "busy", count: 0 });
    await until(() => bridge.sleepRefusal() === undefined ? true : undefined);
    waiting = 1;
    check("quiesce refuses an open approval or question", /approval or question/.test((await call("quiesce")).reason));
    waiting = 0;
    const incoming: InboxItem = { id: "msg", recvKey: "recv", ts: 1, fromId: "peer", fromName: "peer", kind: "dm", mentionsMe: false, historical: false, text: "hello" };
    item = incoming;
    check("quiesce refuses a buffered message", /message waiting/.test((await call("quiesce")).reason));
    item = undefined;
    check("quiesce refuses an independently scheduled job", /scheduled jobs/.test((await call("quiesce")).reason) && !latched);
    const jobs = await sleepCheck();
    check("a sleep check gives the gateway's own reason", jobs.ok === false && jobs.reason === "scheduled jobs", jobs);
    idle = true;
    asked.length = 0;
    check("a caller that did not ask about sleep gets the session, and the gateway is not asked", !("sleep" in await call("session")) && asked.length === 0, asked);
    const silent = await sleepCheck();
    background = "none";
    const known = await sleepCheck();
    check("a sleep check says whether the gateway knows of all work outside a turn", silent.ok && silent.background === "unknown" && known.ok && known.background === "none" && known.sessionId === "profile-id", { silent, known });
    check("a sleep check holds back no turn and latches nothing", !latched && !bridge.quiet && bridge.sleepRefusal() === undefined);
    send(client, { t: "tool", id: "tool", name: "cotal_dm", args: { to: "peer", text: "tool" } });
    await until(() => outbound.has("tool") ? true : undefined);
    check("an idle gateway cannot quiesce while a tool call is in flight", /reply or tool call/.test((await call("quiesce")).reason) && !latched);
    send(client, { t: "reply", target: { peerId: "peer" }, text: "reply" });
    await until(() => outbound.size === 2 ? true : undefined);
    check("an idle gateway cannot quiesce while a reply and tool call are in flight", /reply or tool call/.test((await call("quiesce")).reason) && !latched);
    outbound.get("tool")!();
    await until(() => toolFinished ? true : undefined);
    check("a finished tool does not clear a still-pending reply", /reply or tool call/.test((await call("quiesce")).reason) && !latched);
    outbound.get("reply")!();
    await until(() => bridge.sleepRefusal() === undefined ? true : undefined);
    const commands = hermesCommands(() => bridge, { managedProfile: true });
    holdCheck = true;
    asked.length = 0;
    const checking = call("quiesce");
    await until(() => answerCheck);
    const [setting, model] = await Promise.allSettled([commands.options!.setOption!("busy-input-mode", "steer"), commands.setModel!("smoke", undefined)]);
    check("a setting or model change is refused unsent while Hermes checks whether it can sleep",
      setting.status === "rejected" && setting.reason instanceof OptionRefused && setting.reason.code === "failed-precondition" &&
      model.status === "rejected" && model.reason instanceof CommandRefused && asked.join() === "sleep_check", { setting, model, asked });
    check("the owner's stop still reaches Hermes during that check", await commands.interrupt!() === "interrupted" && asked.join() === "sleep_check,interrupt", asked);
    answerCheck!();
    check("the check then ends as Hermes answers it", (await checking).ok === true && latched);
    check("a stop finds nothing running once Hermes is asleep, and sends nothing", await commands.interrupt!() === "idle" && asked.join() === "sleep_check,interrupt", asked);
    holdCheck = false;
    assert.equal((await call("unquiesce")).ok, true);
    item = { ...incoming, kind: "channel", channel: "general", historical: true };
    const first = await call("quiesce");
    check("a pull-only channel message does not prevent quiesce or change its repeated session proof",
      latched && first.ok && first.sessionId === "profile-id" && (await call("quiesce")).sessionId === first.sessionId);
    item = incoming;
    agent.emit("incoming");
    await assert.rejects(bridge.submitTurn("owner turn"), /quiescing/);
    check("a late message starts only after unquiesce", turns === 0 && (await call("unquiesce")).ok && await until(() => turns === 1 ? true : undefined));
    profile.stop();
    check("quiesce refuses once shutdown starts", /shutting down/.test((await call("quiesce")).reason));
  } finally {
    for (const resolve of outbound.values()) resolve();
    socket?.destroy();
    await bridge.close();
    await new Promise<void>((resolve) => control.close(() => resolve()));
  }
}

const adopt = process.env.COTAL_HERMES_ADOPT_HOME;
const source = process.env.HERMES_HOME;
delete process.env.COTAL_HERMES_ADOPT_HOME;
process.env.HERMES_HOME = join(root, "fork-source");
try {
  await profileSmoke();
  await sleepSmoke();
} catch (error) {
  check("Hermes profile continuation and quiesce", false, error);
} finally {
  if (adopt !== undefined) process.env.COTAL_HERMES_ADOPT_HOME = adopt;
  if (source === undefined) delete process.env.HERMES_HOME;
  else process.env.HERMES_HOME = source;
  discardLaunchArtifacts(artifacts);
  rmSync(root, { recursive: true, force: true });
}
finish();
