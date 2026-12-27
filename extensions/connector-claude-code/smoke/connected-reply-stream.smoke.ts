/** Reply increments through the real command mod hook, command feed and personal app host. Claude
 * Code and identity issuance are fixtures; the event planes and local broker are real.
 *
 * Unchanged main observes managed 3/3 and bound 0/3. This fix observes 3/3 for both.
 *
 * Run: pnpm smoke:claude-connected-reply-stream
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { CotalEndpoint, isReachable, seedChannelRegistry } from "@cotal-ai/core";
import { AGUI_FRAME_KIND, MeshAgent, parseAguiFrame, type AgentConfig, type AguiEvent } from "@cotal-ai/connector-core";
import { CONNECTOR_VERSION } from "@cotal-ai/connector-core/version";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, skipSuite, teardownOnSignal, withDeadline } from "@cotal-ai/smoke-kit";
import { createAppHost } from "../src/app-host.js";
import { createClaudeEventPlane } from "../src/claude-events.js";
import { commandSocketPath, openCommandFeed } from "../src/command-feed.js";
import type { StreamRequest } from "../src/command-frames.js";
// @ts-expect-error the mod is plain JavaScript with no declarations
import { register, stopStream, streamTo } from "../hooks/stream.js";

if (process.platform === "win32") skipSuite("the Claude command feed uses Unix sockets");
const EXPECTED_CELLS = 13;
const { check, finish, passed, failed } = createSuite();
const SPACE = "connected-reply-stream";
const MANAGED_SESSION = "fdac2a57-a0fe-49e3-84d0-e57f44405430";
const BOUND_SESSION = "e84dfa97-c9b4-4bd0-8d15-ce630bb20e37";
const OTHER_SESSION = "702bc117-73c5-4920-b3ff-343857beaf65";
const MANAGED_PROMPT = "managed-prompt";
const BOUND_PROMPT = "prompt-1";
const BOUND_STREAM_KEY = `stream:${BOUND_PROMPT}:1`;
const MANAGED_CHANNEL = "events.local.managed";
const BOUND_CHANNEL = "events.local.connected";
const DELTAS = ["one ", "two ", "three"];
const SAVED = DELTAS.join("");
const plugin = fileURLToPath(new URL("../", import.meta.url));

type Hook = ($: HookContext, event: Record<string, unknown>, next: (e: unknown) => Promise<unknown>) => Promise<unknown>;
interface HookContext {
  plugin: { root: string };
  session: { id(): Promise<string> };
  clock: { after(ms: number, fn: () => void): { cancel(): void } };
  process: { run(argv: string[], init: { stdin: string }): Promise<{ exitCode: number }> };
}
const hooks = new Map<string, Hook>();
register((name: string, hook: Hook) => hooks.set(name, hook));

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function reader(route: string) {
  const socket = createConnection(route);
  socket.on("error", () => socket.destroy());
  socket.once("connect", () => socket.write(`${JSON.stringify({ op: "hello", mod: CONNECTOR_VERSION, claude: "2.1.333" })}\n`));
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  return {
    close: () => socket.destroy(),
    async next(): Promise<StreamRequest> {
      for (;;) {
        const line = await lines.next();
        assert(!line.done, "command reader closed before the request");
        const frame = JSON.parse(line.value) as StreamRequest | { op: "ready" | "policy" };
        if (frame.op === "stream" || frame.op === "unstream") return frame;
      }
    },
  };
}

type StreamStart = Extract<StreamRequest, { op: "stream" }>;
type StreamStop = Extract<StreamRequest, { op: "unstream" }>;

function requireStream(request: StreamRequest | undefined, where: string): StreamStart {
  if (request === undefined) throw new Error(`${where}: the command reader returned no request`);
  if (request.op !== "stream") throw new Error(`${where}: expected stream, got ${request.op}`);
  return request;
}

function requireUnstream(request: StreamRequest | undefined, where: string): StreamStop {
  if (request === undefined) throw new Error(`${where}: the command reader returned no request`);
  if (request.op !== "unstream") throw new Error(`${where}: expected unstream, got ${request.op}`);
  return request;
}

function runHelper(argv: string[], stdin: string, env: NodeJS.ProcessEnv): Promise<{ exitCode: number }> {
  return new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), { env, timeout: 7_000, stdio: ["pipe", "ignore", "ignore"] });
    child.once("error", () => resolve({ exitCode: -1 }));
    child.once("close", (code) => resolve({ exitCode: code ?? -1 }));
    child.stdin!.on("error", () => {});
    child.stdin!.end(stdin);
  });
}

function hookContext(route: string, env: NodeJS.ProcessEnv) {
  let session = MANAGED_SESSION;
  const answers: string[] = [];
  const context: HookContext = {
    plugin: { root: plugin },
    session: { id: async () => session },
    clock: { after: (ms, fn) => { const timer = setTimeout(fn, ms); return { cancel: () => clearTimeout(timer) }; } },
    process: { run: async (argv, { stdin }) => {
      answers.push(stdin);
      return runHelper(argv, stdin, env);
    } },
  };
  return { context, answers, setSession: (value: string) => { session = value; } };
}

async function display(context: HookContext, session: string, transcript: string, message: string, delta: string,
  next: () => Promise<unknown> = async () => undefined, source = hooks): Promise<void> {
  await source.get("classic.MessageDisplay")!(context, {
    session_id: session, transcript_path: transcript,
    prompt_id: session === MANAGED_SESSION ? MANAGED_PROMPT : BOUND_PROMPT, message_id: message, delta,
  }, next);
  await sleep(300);
}

function record(session: string, fields: Record<string, unknown>): string {
  return `${JSON.stringify({ sessionId: session, timestamp: new Date().toISOString(), ...fields })}\n`;
}

function text(events: readonly AguiEvent[]): string[] {
  return events.flatMap((event) => event.type === "TEXT_MESSAGE_CONTENT" ? [String(event.delta)] : []);
}

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const previousTmp = process.env.TMPDIR;
process.env.TMPDIR = dir;
const env = { HOME: dir, TMPDIR: dir, PATH: process.env.PATH };
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const workspace = join(dir, "workspace");
const managedTranscript = join(dir, `${MANAGED_SESSION}.jsonl`);
const boundTranscript = join(dir, `${BOUND_SESSION}.jsonl`);
const cli = join(dir, "identity.cjs");
mkdirSync(workspace);
writeFileSync(managedTranscript, "");
writeFileSync(boundTranscript, "");
writeFileSync(cli, `console.log(JSON.stringify({ ok: true, env: { COTAL_ID: "connected", COTAL_NAME: "connected", COTAL_SPACE: "${SPACE}", COTAL_SERVERS: "${servers}", COTAL_ROLE: "generalist", COTAL_EVENTS: "1", COTAL_EVENT_PAYLOADS: "0", COTAL_WORKSPACE_ROOT: ${JSON.stringify(workspace)} } }));\n`);

async function events(observer: CotalEndpoint, channel: string): Promise<AguiEvent[]> {
  return (await observer.channelHistoryPage(channel, { limit: 100 })).items
    .flatMap((message) => message.parts.filter((part) => part.kind === AGUI_FRAME_KIND).flatMap((part) => parseAguiFrame(part).events));
}

async function waitForText(observer: CotalEndpoint, channel: string, count: number): Promise<AguiEvent[]> {
  const deadline = Date.now() + 5_000;
  let seen = await events(observer, channel);
  while (text(seen).length < count && Date.now() < deadline) {
    await sleep(50);
    seen = await events(observer, channel);
  }
  return seen;
}

async function scenario(): Promise<void> {
  const feed = await openCommandFeed(process.pid, { warn: () => {} });
  const route = commandSocketPath(process.pid);
  const mod = reader(route);
  const observer = new CotalEndpoint({ space: SPACE, servers, card: { name: "Reader", kind: "agent", id: "reader" }, channels: [MANAGED_CHANNEL, BOUND_CHANNEL] });
  observer.on("error", () => {});
  const managedConfig: AgentConfig = { space: SPACE, name: "managed", id: "managed", connector: "claude", kind: "agent", role: "generalist",
    servers, tls: false, subscribe: [], allowSubscribe: [], allowPublish: [], eventPayloadsWithheld: true };
  const managedAgent = new MeshAgent(managedConfig, env);
  managedAgent.on("error", () => {});
  const managedPlane = createClaudeEventPlane(managedAgent, managedConfig, { ...env, COTAL_WORKSPACE_ROOT: workspace });
  const hook = hookContext(route, env);
  const host = createAppHost({ cotal: () => [process.execPath, cli], cwd: dir, env, commands: feed });
  const native = (hook_event_name: string, extra?: Record<string, unknown>) =>
    host.nativeEvent({ hook_event_name, session_id: BOUND_SESSION, transcript_path: boundTranscript, ...extra });
  let connection: Awaited<ReturnType<typeof host.open>> | undefined;
  try {
    await observer.start();
    void managedAgent.start().catch(() => {});
    await managedAgent.waitUntilConnected(10_000);
    writeFileSync(managedTranscript, record(MANAGED_SESSION,
      { type: "user", uuid: "managed-user", promptId: MANAGED_PROMPT, origin: { kind: "human" }, message: { content: "managed prompt" } }));
    managedPlane.events.adopt(managedTranscript, "startup");
    managedPlane.events.flush(managedTranscript);
    await managedPlane.events.settled();
    feed.stream(managedPlane.deltas, managedPlane.compaction, managedPlane.feedLost);
    const managedStream = requireStream(await withDeadline(mod.next(), 5_000, "managed reply stream"), "managed reply stream");
    streamTo({ ...managedStream, route }, process.execPath);
    for (let i = 0; i < DELTAS.length; i++) await display(hook.context, MANAGED_SESSION, managedTranscript, "managed-message", DELTAS[i]!);
    const managedEvents = await waitForText(observer, MANAGED_CHANNEL, 4);
    const managedIncrements = text(managedEvents).filter((value) => DELTAS.includes(value));
    console.log(`managed increments: ${managedIncrements.length} of 3`);
    check("managed reader receives every displayed increment", managedIncrements.length === 3, managedIncrements);

    stopStream({ ...managedStream, route });
    const beforeApproval = hook.answers.length;
    for (let i = 0; i < DELTAS.length; i++) await display(hook.context, BOUND_SESSION, boundTranscript, "before-approval", DELTAS[i]!);
    console.log(`before-approval increments: ${hook.answers.length - beforeApproval}`);
    check("nothing is relayed before the personal connection is approved and active", hook.answers.length === beforeApproval);

    appendFileSync(boundTranscript,
      record(BOUND_SESSION, { type: "user", uuid: "old-user", promptId: "old-prompt", origin: { kind: "human" }, message: { content: "old prompt" } }) +
      record(BOUND_SESSION, { type: "assistant", uuid: "old-answer", message: { id: "old", content: [{ type: "text", text: "before connection" }] } }));
    await native("SessionStart", { source: "startup" });
    connection = await host.open("local", "connected", BOUND_SESSION);
    const boundStream = requireStream(await withDeadline(mod.next(), 5_000, "bound reply stream"), "bound reply stream");
    check("the active personal connection requests one session-bound stream",
      boundStream.binding?.session === BOUND_SESSION, boundStream);
    streamTo({ ...boundStream, route }, process.execPath);
    await sleep(300);
    const afterActivation = await events(observer, BOUND_CHANNEL);
    check("activation starts at its transcript boundary and replays no earlier reply text",
      !text(afterActivation).includes("before connection"), text(afterActivation));
    appendFileSync(boundTranscript, record(BOUND_SESSION,
      { type: "user", uuid: "bound-user", promptId: BOUND_PROMPT, origin: { kind: "human" }, message: { content: "bound prompt" } }));
    await native("UserPromptSubmit", { prompt_id: BOUND_PROMPT });

    hook.setSession(BOUND_SESSION);
    await display(hook.context, BOUND_SESSION, boundTranscript, "bound-message", DELTAS[0]!);
    const reloadedHooks = new Map<string, Hook>();
    // A query creates a fresh instance of the shipped module, as a plugin reload does. The active
    // command reader gives that instance its still-current bound request; no displayed text is replayed.
    const reloaded = await import(new URL(`../hooks/stream.js?reload=${Date.now()}`, import.meta.url).href) as {
      register(on: (name: string, hook: Hook) => void): void;
      streamTo(request: StreamRequest & { route: string }, node: string): void;
      stopStream(request: StreamRequest & { route: string }): void;
    };
    reloaded.register((name, handler) => reloadedHooks.set(name, handler));
    reloaded.streamTo({ ...boundStream, route }, process.execPath);
    for (let i = 1; i < DELTAS.length; i++)
      await display(hook.context, BOUND_SESSION, boundTranscript, "bound-message", DELTAS[i]!, undefined, reloadedHooks);
    const streamed = await waitForText(observer, BOUND_CHANNEL, 4);
    const boundIncrements = text(streamed).filter((value) => DELTAS.includes(value));
    console.log(`same-session bound increments: ${boundIncrements.length} of 3`);
    check("the same-session bound reader receives every displayed increment", boundIncrements.length === 3, boundIncrements);
    check("a hook reload mid-reply replays no earlier text and continues only the active binding",
      text(streamed).filter((value) => value === DELTAS[0]).length === 1 && boundIncrements.join("") === SAVED,
      boundIncrements);

    const beforeOther = hook.answers.length;
    hook.setSession(OTHER_SESSION);
    for (let i = 0; i < DELTAS.length; i++)
      await display(hook.context, OTHER_SESSION, join(dir, `${OTHER_SESSION}.jsonl`), "other-message", DELTAS[i]!, undefined, reloadedHooks);
    console.log(`other-session bound increments: ${hook.answers.length - beforeOther} of 3`);
    check("a binding for another session receives no displayed increment", hook.answers.length === beforeOther);

    hook.setSession(BOUND_SESSION);
    const beforeSubagent = hook.answers.length;
    await reloadedHooks.get("classic.MessageDisplay")!(hook.context, {
      session_id: BOUND_SESSION, transcript_path: boundTranscript, prompt_id: BOUND_PROMPT, message_id: "subagent-message",
      agent_id: "subagent-1", delta: "private subagent reply",
    }, async () => undefined);
    await sleep(300);
    check("a bound stream still excludes a subagent's displayed reply", hook.answers.length === beforeSubagent);

    appendFileSync(boundTranscript, record(BOUND_SESSION,
      { type: "assistant", uuid: "bound-answer", message: { id: "answer", content: [{ type: "text", text: SAVED }] } }));
    await native("Stop", { prompt_id: BOUND_PROMPT });
    let saved = await events(observer, BOUND_CHANNEL);
    const savedDeadline = Date.now() + 5_000;
    while (!saved.some((event) => event.type === "TEXT_MESSAGE_END" && "messageId" in event &&
      (event as { messageId?: unknown }).messageId === BOUND_STREAM_KEY) && Date.now() < savedDeadline) {
      await sleep(50);
      saved = await events(observer, BOUND_CHANNEL);
    }
    const answerEvents = saved.filter((event) => "messageId" in event && (event as { messageId?: unknown }).messageId === BOUND_STREAM_KEY);
    const answerText = text(answerEvents).join("");
    const starts = answerEvents.filter((event) => event.type === "TEXT_MESSAGE_START").length;
    const ends = answerEvents.filter((event) => event.type === "TEXT_MESSAGE_END").length;
    check("the saved transcript closes the streamed message as the one saved copy",
      answerText === SAVED && starts === 1 && ends === 1 && !saved.some((event) => "messageId" in event && (event as { messageId?: unknown }).messageId === "bound-answer#0"),
      { answerText, starts, ends, types: saved.map((event) => event.type) });
    console.log(`saved copies: ${answerText === SAVED && starts === 1 && ends === 1 ? 1 : 0}`);

    const oldBinding = boundStream.binding?.id;
    await host.close("local", connection.id);
    connection = undefined;
    const detached = requireUnstream(await withDeadline(mod.next(), 5_000, "bound reply stream detach"), "bound reply stream detach");
    reloaded.stopStream({ ...detached, route });
    const beforeDetach = hook.answers.length;
    for (let i = 0; i < DELTAS.length; i++)
      await display(hook.context, BOUND_SESSION, boundTranscript, "detached-message", DELTAS[i]!, undefined, reloadedHooks);
    console.log(`after-detach increments: ${hook.answers.length - beforeDetach}`);
    check("a detached binding stops displayed increments at once", hook.answers.length === beforeDetach, detached);

    connection = await host.open("local", "connected", BOUND_SESSION);
    const replacement = requireStream(await withDeadline(mod.next(), 5_000, "replacement bound reply stream"), "replacement bound reply stream");
    check("a replacement binding has a fresh id and the old id no longer owns the stream",
      replacement.binding?.session === BOUND_SESSION && replacement.binding.id !== oldBinding, replacement);
    reloaded.streamTo({ ...boundStream, route }, process.execPath);
    const captured = reloadedHooks.get("classic.MessageDisplay")!(hook.context, {
      session_id: BOUND_SESSION, transcript_path: boundTranscript, prompt_id: "prompt-2", message_id: "captured-old", delta: "old",
    }, async () => { reloaded.streamTo({ ...replacement, route }, process.execPath); });
    const beforeCaptured = hook.answers.length;
    await captured;
    await sleep(300);
    console.log(`before-reload increments: ${hook.answers.length - beforeCaptured}`);
    check("a callback shown before a reader reload cannot follow the old binding into its replacement", hook.answers.length === beforeCaptured);

    check(`every cell ran - ${EXPECTED_CELLS} expected`, passed() + failed() === EXPECTED_CELLS - 1,
      `${passed() + failed()} cells ran before the count`);
  } finally {
    if (connection) await host.close("local", connection.id).catch(() => {});
    mod.close();
    feed.close();
    managedPlane.stop();
    await Promise.all([managedPlane.events.close().catch(() => {}), managedAgent.stop().catch(() => {}), host.closeAll(), observer.stop()]);
  }
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await seedChannelRegistry({ servers, space: SPACE, file: { defaults: { replay: false }, channels: {
    [MANAGED_CHANNEL]: { replay: true }, [BOUND_CHANNEL]: { replay: true },
  } } });
  await scenario();
} catch (error) {
  check("the connected reply stream scenario ran to completion", false, error);
} finally {
  await killAndAwaitExit(broker);
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
  if (previousTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmp;
  finish();
}
