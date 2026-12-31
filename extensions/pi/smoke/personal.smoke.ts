import nodeAssert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CotalEndpoint, DEV_OWNER, eventChannel, isReachable, registry, type ConnectorSetupProvider } from "@cotal-ai/core";
import { DOCS_VERSION, isAguiFramePart, parseAguiFrame } from "@cotal-ai/connector-core";
import { countedAssert, emitSentinel, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai";
import {
  AuthStorage, createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices,
  ModelRegistry, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
const { piConnector } = await import(new URL("../dist/index.js", import.meta.url).href) as typeof import("../src/index.js");

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const { cells } = counted;
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-pi-personal-")));
const brokerRoot = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const port = await pickFreePort();
const server = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-js", "-p", String(port), "-sd", brokerRoot], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, brokerRoot);
const agentDir = join(root, "agent");
const project = join(root, "project");
const sessions = join(root, "sessions");
const install = join(agentDir, "extensions", "cotal");
const state = join(root, "state");
const decision = join(root, "decision");
const savedKey = join(root, "saved-key");
const unblock = join(root, "unblock");
const log = join(root, "argv.jsonl");
const cli = join(root, "fixture.cjs");
const id = "a".repeat(26);
const approval = { id, url: `https://authority.example/approve/${id}`, expiresAt: "2099-01-01T00:00:00.000Z" };
const space = "pi_personal_smoke";
const actor = "pi_personal_actor";
const peer = "pi_personal_peer";
const launch = { COTAL_NAME: peer, COTAL_ID: actor, COTAL_SPACE: space, COTAL_SERVERS: server,
  COTAL_EVENTS: "1", COTAL_WORKSPACE_ROOT: state, COTAL_SUBSCRIBE: "", COTAL_EVENT_PAYLOADS: "0" };
const provider = registerFauxProvider({ provider: "pi-personal-smoke" });
const auth = AuthStorage.inMemory();
auth.setRuntimeApiKey("pi-personal-smoke", "test");
const observer = new CotalEndpoint({ space, servers: server, watchPresence: false, card: { name: "observer", kind: "endpoint", id: "observer" } });
const frames: ReturnType<typeof parseAguiFrame>[] = [];
const eventFailures: string[] = [];
const report = console.error;
console.error = (...args) => {
  if (String(args[0]).includes("Pi AG-UI emitter stopped")) eventFailures.push(String(args[0]));
  report(...args);
};
observer.on("message", (msg, delivery) => {
  for (const part of msg.parts) if (isAguiFramePart(part)) frames.push(parseAguiFrame(part));
  delivery.ack();
});

async function waitFor(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const end = Date.now() + 6_000;
  while (!(await check())) {
    if (Date.now() >= end) throw new Error(label);
    await delay(25);
  }
}

function prepare(): void {
  for (const path of [project, install, state]) mkdirSync(path, { recursive: true, mode: 0o700 });
  copyFileSync(new URL("../dist/standalone.js", import.meta.url), join(install, "index.js"));
  const pending = { ok: false, pending: true, requestId: "pi-fixture-request", proposed: null, approval };
  writeFileSync(cli, `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
const mode = fs.existsSync(${JSON.stringify(decision)}) && fs.readFileSync(${JSON.stringify(decision)}, 'utf8');
const name = args[args.indexOf('--name') + 1];
const ready = { ok: true, env: ${JSON.stringify(launch)}, retire: { dir: 'fixture-dir' } };
let reply = { ok: true };
const saved = ${JSON.stringify(savedKey)};
if (args[1] === 'saved-approval' && fs.existsSync(saved) && fs.readFileSync(saved, 'utf8') === args[args.indexOf('--session') + 1])
  reply.savedApproval = 'SAVED_CHAT_GUIDANCE';
if (args[1] === 'provision') {
  if (mode === 'race') {
    const end = Date.now() + 5000;
    while (!fs.existsSync(${JSON.stringify(unblock)}) && Date.now() < end)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    reply = ready;
  } else if (name === 'local_peer' || mode === 'approve') reply = ready;
  else if (mode === 'deny') reply = { ok: false, refused: 'denied', error: 'The person denied this request' };
  else reply = ${JSON.stringify(pending)};
}
console.log(JSON.stringify(reply));`, { mode: 0o600 });
}

async function installPersonalExtension(): Promise<void> {
  const cotal = [process.execPath, cli];
  rmSync(join(install, "index.js"));
  rmdirSync(install);
  assert.ok(piConnector.setup);
  const action = registry.resolve<ConnectorSetupProvider>("connector-setup", piConnector.setup.name).connector;
  assert.ok(action, "Pi's setup provider exposes its install action");
  await action.run({ cotal });
}

type RuntimeInput = { cwd: string; agentDir: string; sessionManager: SessionManager;
  sessionStartEvent?: { type: "session_start"; reason: "startup" | "reload" | "new" | "resume" | "fork"; previousSessionFile?: string } };
async function createRuntime({ cwd, agentDir, sessionManager, sessionStartEvent }: RuntimeInput) {
  const services = await createAgentSessionServices({ cwd, agentDir, authStorage: auth,
    modelRegistry: ModelRegistry.inMemory(auth),
    settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }) });
  return { ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent,
    model: provider.getModel(), noTools: "builtin" })), services, diagnostics: services.diagnostics };
}

async function open(sessionManager: SessionManager) {
  const runtime = await createAgentSessionRuntime(createRuntime, { cwd: project, agentDir, sessionManager });
  const bind = (session: typeof runtime.session) => session.bindExtensions({ mode: "print", onError: (error) => assert.fail(String(error)) });
  runtime.setRebindSession(bind);
  await bind(runtime.session);
  return runtime;
}

type Native = Awaited<ReturnType<typeof open>>["session"];
async function ask(native: Native, tool: string, args: Record<string, unknown>, after: string): Promise<string> {
  provider.setResponses([
    fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" }),
    fauxAssistantMessage(after),
  ]);
  await native.prompt(`Use ${tool}.`);
  const last = native.sessionManager.getEntries().findLast((e) => e.type === "message" && e.message.role === "toolResult");
  assert.ok(last?.type === "message" && last.message.role === "toolResult" && last.message.toolName === tool, `Pi executed ${tool}`);
  return last.message.content.map((block) => block.type === "text" ? block.text : "").join("\n");
}

async function checkUnsupportedPlatform(native: Native): Promise<void> {
  const getuid = Object.getOwnPropertyDescriptor(process, "getuid");
  Object.defineProperty(process, "getuid", { value: undefined, configurable: true });
  try {
    assert.match(await ask(native, "cotal_connect", { name: peer, space }, "unsupported"), /not supported on this platform/i);
    assert.equal(calls().length, 0, "no CLI call without a way to verify ownership");
  } finally {
    if (getuid) Object.defineProperty(process, "getuid", getuid);
    else Reflect.deleteProperty(process, "getuid");
  }
}

const calls = (): Array<{ args: string[]; cwd: string }> => existsSync(log)
  ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
const shown = async () => (await observer.readPresence()).find(({ card }) => card.name === peer);
const online = async () => (await observer.readPresence()).some(({ card, status }) => card.name === peer && status !== "offline");
const text = () => frames.flatMap((f) => f.events).flatMap((e) => e.type === "TEXT_MESSAGE_CONTENT" ? [e.delta] : []).join("");
const eventState = join(state, ".cotal");

async function approvalFlow(a: Awaited<ReturnType<typeof open>>, b: Awaited<ReturnType<typeof open>>): Promise<void> {
  const pending = await ask(a.session, "cotal_connect", { name: peer, space }, "before-approval-marker");
  assert.match(pending, /This conversation is not connected/);
  assert.ok(pending.includes(approval.url));
  const first = calls()[0]!;
  assert.equal(first.cwd, project);
  assert.ok(first.args.includes("--require-approval") && first.args.includes(DOCS_VERSION));
  assert.match(first.args[first.args.indexOf("--session") + 1]!, /^pi_[a-f0-9]{64}$/);
  assert.match(await ask(b.session, "cotal_connect", { name: peer, space, approval_id: id }, "foreign-pending"), /approval_id/);
  assert.equal(calls().filter(({ args }) => args[1] === "provision").length, 1);
  assert.equal(await online(), false);
  assert.equal(existsSync(eventState), false);
  assert.equal(frames.length, 0);
  writeFileSync(decision, "approve");
  assert.equal(await online(), false, "browser approval alone never joins Pi");
  const approved = await ask(a.session, "cotal_connect", { name: peer, space, approval_id: id }, "after-approval-marker");
  const connection = /connection_id: ([a-f0-9-]+)/.exec(approved)?.[1];
  assert.ok(connection, approved);
  await waitFor(online, "approved Pi connection appeared in presence");
  await waitFor(() => text().includes("after-approval-marker"), "approved Pi reply reached the event observer");
  assert.doesNotMatch(JSON.stringify(frames), /before-approval-marker|authority\.example|Connected as/);
  assert.ok(frames.every((frame) => frame.threadId === a.session.sessionManager.getSessionId()));
  assert.match(await ask(b.session, "cotal_disconnect", { connection_id: connection }, "foreign-disconnect"), /cotal_connect/);
  assert.match(await ask(b.session, "cotal_inbox", { connection_id: connection }, "foreign-read"), /cotal_connect/);
  assert.match(await ask(a.session, "cotal_connection_status", { connection_id: connection }, "owner-read"), /ready/i);
  assert.equal(await online(), true);
  await turnsInTheRoster(a.session);
  const activePath = a.session.sessionManager.getSessionFile()!;
  await a.newSession();
  assert.ok(calls().some(({ args }) => args[1] === "retire"), "native replacement retired the leaving connection");
  assert.match(await ask(a.session, "cotal_inbox", { connection_id: connection }, "replacement-read"), /cotal_connect/);
  const user = a.session.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
  assert.ok(user);
  await a.fork(user.id, { position: "at" });
  assert.match(await ask(a.session, "cotal_inbox", { connection_id: connection }, "fork-read"), /cotal_connect/);
  await a.switchSession(activePath);
  assert.match(await ask(a.session, "cotal_connect", { name: peer, space, approval_id: id }, "old-approval"), /approval_id/);
  assert.doesNotMatch(text(), /foreign-|replacement-read/);
}

/** A connected chat's turns in the roster: working while one runs, then idle, and a failed one names
 *  its failure until the next starts. */
async function turnsInTheRoster(native: Native): Promise<void> {
  assert.equal((await shown())?.status, "idle", "the turn that connected the chat has ended");
  let during: string | undefined;
  const reply = (message: ReturnType<typeof fauxAssistantMessage>) => async () => {
    during = undefined;
    await waitFor(async () => (during = (await shown())?.status) === "working", "a running Pi turn shows as working").catch(() => {});
    return message;
  };
  provider.setResponses([reply(fauxAssistantMessage("a plain reply"))]);
  await native.prompt("Answer without a tool.");
  assert.equal(during, "working", "a running Pi turn shows as working");
  await waitFor(async () => (await shown())?.status === "idle", "a finished Pi turn shows as idle");
  assert.equal((await shown())?.condition, undefined, "a finished Pi turn has no failure");
  provider.setResponses([reply(fauxAssistantMessage("", { stopReason: "error", errorMessage: "PROVIDER_ERROR_TEXT" }))]);
  await native.prompt("Fail.");
  await waitFor(async () => (await shown())?.status === "idle", "a failed Pi turn ends as idle");
  assert.equal((await shown())?.condition?.code, "failed", "a failed Pi turn says so");
  assert.doesNotMatch(JSON.stringify(await shown()), /PROVIDER_ERROR_TEXT/, "the provider's text is not in presence");
  provider.setResponses([reply(fauxAssistantMessage("", { stopReason: "aborted" }))]);
  await native.prompt("Stop.");
  await waitFor(async () => (await shown())?.status === "idle", "a stopped Pi turn ends as idle");
  assert.equal((await shown())?.condition, undefined, "the next turn cleared the failure, and a stopped turn is none");
}

async function savedChat(make: () => ReturnType<typeof open>): Promise<void> {
  const runtime = await make();
  const prior = "11111111-1111-4111-8111-111111111111";
  let path: string;
  try {
    await ask(runtime.session, "cotal_inbox", { connection_id: prior }, "original");
    const request = calls().at(-1)!.args;
    assert.equal(request[1], "saved-approval");
    writeFileSync(savedKey, request[request.indexOf("--session") + 1]!);
    path = runtime.session.sessionManager.getSessionFile()!;
  } finally { await runtime.dispose(); }
  const read = async () => {
    const next = await open(SessionManager.open(path, sessions));
    try { return await ask(next.session, "cotal_inbox", { connection_id: prior }, "reopened"); }
    finally { await next.dispose(); }
  };
  assert.match(await read(), /SAVED_CHAT_GUIDANCE/);
  renameSync(path, `${path}.original`);
  copyFileSync(`${path}.original`, path);
  assert.doesNotMatch(await read(), /SAVED_CHAT_GUIDANCE/);
  rmSync(savedKey);
}

async function localAndDenied(make: () => ReturnType<typeof open>): Promise<void> {
  const runtime = await make();
  const before = frames.length;
  try {
    writeFileSync(decision, "deny");
    assert.match(await ask(runtime.session, "cotal_connect", { name: peer, space }, "after-denial"), /person denied/);
    assert.equal(await online(), false);
    assert.equal(frames.length, before);
    const local = await ask(runtime.session, "cotal_connect", { name: "local_peer", space }, "local-reply");
    const connection = /connection_id: ([a-f0-9-]+)/.exec(local)?.[1];
    assert.ok(connection, local);
    await waitFor(() => text().includes("local-reply"), "open local connection publishes its own reply");
    assert.doesNotMatch(text(), /after-denial/);
    assert.match(await ask(runtime.session, "cotal_disconnect", { connection_id: connection }, "local-disconnected"), /Disconnected/);
  } finally { await runtime.dispose(); }
  rmSync(decision);
}

async function raceShutdown(make: () => ReturnType<typeof open>): Promise<void> {
  const runtime = await make();
  const before = calls().length;
  try {
    writeFileSync(decision, "race");
    provider.setResponses([
      fauxAssistantMessage([fauxToolCall("cotal_connect", { name: peer, space })], { stopReason: "toolUse" }),
      fauxAssistantMessage("late-reply"),
    ]);
    const prompting = runtime.session.prompt("Start a connection, then shut down while it provisions.");
    await waitFor(() => calls().length > before, "provision was admitted before shutdown");
    // Invoke the same native hook as runtime replacement, with no dependence on the TUI's busy checks.
    const runner = (runtime.session as unknown as { _extensionRunner: { emit(event: { type: "session_shutdown"; reason: "quit" }): Promise<void> } })._extensionRunner;
    const shutdown = runner.emit({ type: "session_shutdown", reason: "quit" });
    await delay(0);
    writeFileSync(unblock, "release");
    await Promise.all([shutdown, prompting]);
    assert.equal(await online(), false);
    assert.ok(calls().slice(before).some(({ args }) => args[1] === "retire"));
    assert.doesNotMatch(text(), /late-reply/);
  } finally { await runtime.dispose(); }
}

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_HOME = join(root, "cotal-home");
process.env.PI_CODING_AGENT_DIR = agentDir;
try {
  prepare();
  await waitFor(() => isReachable(server), "owned smoke broker started");
  await observer.start();
  await observer.joinChannel(eventChannel({ owner: DEV_OWNER, actor }));
  const make = () => open(SessionManager.create(project, sessions));
  const inert = await make();
  try { assert.ok(!inert.session.getActiveToolNames().includes("cotal_connect")); }
  finally { await inert.dispose(); }
  await installPersonalExtension();
  assert.equal(readFileSync(join(install, "release"), "utf8").trim(), DOCS_VERSION);
  const installed = await make();
  try {
    assert.ok(installed.session.getActiveToolNames().includes("cotal_connect"), "Pi's loader activates the setup-installed Cotal extension");
    await checkUnsupportedPlatform(installed.session);
  } finally { await installed.dispose(); }
  writeFileSync(join(install, "release"), "wrong-release\n", { mode: 0o600 });
  const skew = await make();
  try { assert.match(await ask(skew.session, "cotal_connect", { name: peer, space }, "skew"), /cotal setup --harness pi/); }
  finally { await skew.dispose(); }
  assert.equal(calls().length, 0);
  writeFileSync(join(install, "release"), `${DOCS_VERSION}\n`);
  const a = await make();
  try {
    const b = await make();
    try { await approvalFlow(a, b); }
    finally { await b.dispose(); }
  } finally { await a.dispose(); }
  await waitFor(async () => !(await online()), "personal seat retired");
  await savedChat(make);
  await localAndDenied(make);
  await waitFor(async () => !(await online()), "local seat retired");
  await raceShutdown(make);
  Object.assign(process.env, launch, { COTAL_EVENTS: "0" });
  try {
    const managed = await make();
    try {
      assert.ok(managed.session.getActiveToolNames().includes("cotal_inbox"));
      assert.ok(!managed.session.getActiveToolNames().includes("cotal_connect"));
      await waitFor(online, "identity-bearing path takes precedence over personal setup");
    } finally { await managed.dispose(); }
  } finally { for (const key of Object.keys(launch)) delete process.env[key]; }
  assert.deepEqual(eventFailures, [], "the next turn never interleaves a tool with the previous run's closing frame");
} finally {
  console.error = report;
  provider.unregister();
  await observer.stop();
  await killAndAwaitExit(broker);
  releaseBroker();
  rmSync(brokerRoot, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}
emitSentinel({ passed: cells(), failed: 0 });
