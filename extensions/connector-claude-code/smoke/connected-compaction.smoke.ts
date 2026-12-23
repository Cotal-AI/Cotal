/** The connected Claude host, command mod, event plane and a local broker. Only identity issuance
 * and Claude Code are fixtures. The transcript is written by this suite. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { CotalEndpoint, isReachable, seedChannelRegistry } from "@cotal-ai/core";
import { AGUI_FRAME_KIND, parseAguiFrame, type AguiEvent } from "@cotal-ai/connector-core";
import { CONNECTOR_VERSION } from "@cotal-ai/connector-core/version";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, skipSuite, teardownOnSignal, withDeadline } from "@cotal-ai/smoke-kit";
import { createAppHost } from "../src/app-host.js";
import { commandSocketPath, openCommandFeed } from "../src/command-feed.js";
import type { StreamRequest } from "../src/command-frames.js";
// @ts-expect-error the mod is plain JavaScript with no declarations
import { register, stopStream, streamTo } from "../hooks/stream.js";

if (process.platform === "win32") skipSuite("the Claude command feed uses Unix sockets");
const { check, finish } = createSuite();
const SUMMARY = "synthetic summary from compaction";
const CONTENT = "synthetic context replaced by compaction";
const DELTA = "synthetic display-only reply text";
const SESSION = "7b4d7aad-4141-4d54-9ca4-941ecde90c33";
const ACTOR = "connected";
const CHANNEL = `events.local.${ACTOR}`;
const SPACE = "connected-compaction";
const plugin = fileURLToPath(new URL("../", import.meta.url));

type Hook = ($: unknown, event: Record<string, unknown>, next: (e: unknown) => Promise<unknown>) => Promise<unknown>;
const hooks = new Map<string, Hook>();
register((name: string, hook: Hook) => hooks.set(name, hook));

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
        // The connection also asks the mod for its native policy; this reader answers only for the stream.
        const frame = JSON.parse(line.value) as StreamRequest | { op: "ready" | "policy" };
        if (frame.op === "stream" || frame.op === "unstream") return frame;
      }
    },
  };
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

function makeCompaction(route: string, stream: StreamRequest, transcriptPath: string, env: NodeJS.ProcessEnv) {
  const replies: string[] = [];
  const exits: number[] = [];
  const calls: Array<{ frame: { phase?: string }; target: string; exitCode: number }> = [];
  let session = SESSION;
  let loseEnd = false;
  streamTo({ ...stream, route }, process.execPath);
  const $ = {
    plugin: { root: plugin },
    session: { id: async () => session },
    clock: { after: (ms: number, fn: () => void) => { const timer = setTimeout(fn, ms); return { cancel: () => clearTimeout(timer) }; } },
    process: { run: async (argv: string[], { stdin }: { stdin: string }) => {
      replies.push(stdin);
      const frame = JSON.parse(stdin) as { phase?: string };
      const { phase } = frame;
      const args = loseEnd && phase === "completed" ? [...argv.slice(0, -1), `${route}.missing`] : argv;
      const result = await runHelper(args, stdin, env);
      exits.push(result.exitCode);
      calls.push({ frame, target: args.at(-1)!, exitCode: result.exitCode });
      return result;
    } },
  };
  return {
    replies, exits, calls,
    loseEnd: () => { loseEnd = true; },
    setSession: (id: string) => { session = id; },
    display: (prompt: string) => hooks.get("classic.MessageDisplay")!($, {
      session_id: session, transcript_path: transcriptPath, prompt_id: prompt, message_id: "m", delta: DELTA,
    }, async () => undefined),
    run: (agentId?: string) => hooks.get("session.compact")!($, { trigger: "auto", agentId, messages: [{ role: "user", text: CONTENT }] },
      async () => ({ messages: [{ role: "user", text: SUMMARY }] })),
  };
}

function markers(events: readonly AguiEvent[]) {
  return events.flatMap((e) => e.type === "CUSTOM" && e.name === "cotal.context.compaction"
    ? [e.value as { attemptId: string; phase: string; reason?: string }]
    : []);
}

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const priorTmp = process.env.TMPDIR;
process.env.TMPDIR = dir;
const env = { HOME: dir, TMPDIR: dir, PATH: process.env.PATH };
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const cli = join(dir, "identity.cjs");
const transcript = join(dir, `${SESSION}.jsonl`);
const workspace = join(dir, "workspace");
mkdirSync(workspace);
writeFileSync(transcript, "");
const printed = { COTAL_ID: ACTOR, COTAL_NAME: ACTOR, COTAL_SPACE: SPACE, COTAL_SERVERS: servers,
  COTAL_ROLE: "generalist", COTAL_EVENTS: "1", COTAL_EVENT_PAYLOADS: "0", COTAL_WORKSPACE_ROOT: workspace };
writeFileSync(cli, `console.log(JSON.stringify({ ok: true, env: ${JSON.stringify(printed)} }));\n`);

async function connected() {
  const feed = await openCommandFeed(process.pid, { warn: () => {} });
  const route = commandSocketPath(process.pid);
  const mod = reader(route);
  const host = createAppHost({ cotal: () => [process.execPath, cli], cwd: dir, env, commands: feed });
  const observer = new CotalEndpoint({ space: SPACE, servers, card: { name: "Reader", kind: "agent", id: "reader" }, channels: [CHANNEL] });
  observer.on("error", () => {});
  const native = (hook_event_name: string, extra?: Record<string, unknown>) =>
    host.nativeEvent({ hook_event_name, session_id: SESSION, transcript_path: transcript, ...extra });
  const frames = async () => (await observer.channelHistoryPage(CHANNEL, { limit: 50 })).items
    .flatMap((m) => m.parts.filter((p) => p.kind === AGUI_FRAME_KIND).map(parseAguiFrame));
  try {
    await observer.start();
    await native("SessionStart", { source: "startup" });
    const conn = await host.open("local", ACTOR, SESSION);
    const stream = await withDeadline(mod.next(), 5_000, "compaction stream request");
    assert(stream?.op === "stream" && stream.binding?.session === SESSION, "the bound connection requested its compaction stream");
    const hook = makeCompaction(route, stream, transcript, env);
    for (const n of [1, 2]) {
      const prompt = `prompt-${n}`;
      const entry = (fields: Record<string, unknown>) => appendFileSync(transcript,
        `${JSON.stringify({ sessionId: SESSION, timestamp: new Date().toISOString(), ...fields })}\n`);
      entry({ type: "user", uuid: `u-${n}`, promptId: prompt, origin: { kind: "human" }, message: { content: `prompt ${n}` } });
      await native("UserPromptSubmit", { prompt_id: prompt });
      await hook.display(prompt);
      if (n === 1) {
        const beforeDifferent = hook.replies.length;
        hook.setSession("another-session");
        await hook.run();
        check("a different conversation sends no compaction edge to the connected feed", hook.replies.length === beforeDifferent, hook.replies);
        hook.setSession(SESSION);
        const beforeSubagent = hook.replies.length;
        await hook.run("subagent");
        check("a subagent compaction sends no edge to the connected feed", hook.replies.length === beforeSubagent, hook.replies);
      } else hook.loseEnd();
      await hook.run();
      entry({ type: "user", uuid: `summary-${n}`, isCompactSummary: true, message: { content: SUMMARY } });
      await native("Stop", { prompt_id: prompt });
    }
    let wire = await frames();
    const deadline = Date.now() + 5_000;
    while (wire.flatMap((f) => f.events).filter((e) => e.type === "RUN_FINISHED").length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      wire = await frames();
    }
    const events = wire.flatMap((f) => f.events);
    const seen = markers(events);
    const order = events.flatMap((e) => e.type === "RUN_STARTED" || e.type === "RUN_FINISHED" ? [e.type] : markers([e]).map((m) => m.phase));
    check("connected automatic compaction publishes started and one completed inside its run",
      order.slice(0, 4).join() === "RUN_STARTED,started,completed,RUN_FINISHED" && seen[0]?.attemptId === seen[1]?.attemptId && seen[0]?.reason === "auto", order);
    const failed = hook.calls.filter((call) => call.exitCode !== 0);
    check("connected loss publishes no end and the run still finishes",
      order.slice(4).join() === "RUN_STARTED,started,RUN_FINISHED" && failed.length === 1 &&
        failed[0]?.frame.phase === "completed" && failed[0].target === `${route}.missing`,
      { order, exits: hook.exits, failed });
    const serialized = JSON.stringify(wire);
    check("connected frames contain streamed reply text but neither the summary nor replaced context",
      serialized.includes(DELTA) && [SUMMARY, CONTENT].every((text) => !serialized.includes(text)));
    await host.close("local", conn.id);
    const detached = await withDeadline(mod.next(), 5_000, "compaction stream detach");
    check("disconnect detaches the old stream", detached?.op === "unstream" && detached.id === stream.id, detached);
    stopStream({ ...detached, route });
    const beforeDetach = hook.replies.length;
    await hook.run();
    check("the mod stops relaying compaction after unstream", hook.replies.length === beforeDetach, hook.replies.slice(beforeDetach));
    await host.open("local", ACTOR, SESSION);
    const replacement = await withDeadline(mod.next(), 5_000, "replacement compaction stream");
    check("reconnecting the same conversation gives the replacement its own binding",
      replacement?.op === "stream" && replacement.binding?.session === SESSION && replacement.binding.id !== stream.binding.id, replacement);
    const late = await runHelper([process.execPath, join(plugin, "dist", "command-reader.cjs"), "answer", route],
      JSON.stringify({ op: "compaction", id: stream.id, attemptId: "late-old-binding", phase: "completed", reason: "auto" }), env);
    check("a late edge under the old stream id is refused after reconnect", late.exitCode === 1, late);
  } finally {
    mod.close();
    feed.close();
    await Promise.all([host.closeAll(), observer.stop()]);
  }
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await seedChannelRegistry({ servers, space: SPACE, file: { defaults: { replay: false }, channels: { [CHANNEL]: { replay: true } } } });
  await connected();
} catch (error) {
  check("the connected compaction scenario ran to completion", false, error);
} finally {
  await killAndAwaitExit(broker);
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
  if (priorTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = priorTmp;
  finish();
}
