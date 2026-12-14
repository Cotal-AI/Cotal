/** A real OpenCode CLI, private mesh and loopback model. Set COTAL_OPENCODE_BIN and
 * COTAL_OPENCODE_VERSION to test a specific build. Run: pnpm smoke:opencode2-idle:live. */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { CotalEndpoint, isReachable, mintLifecycleUid, seedChannelRegistry } from "@cotal-ai/core";
import { controlCall } from "@cotal-ai/core/control-exchange";
import { awaitBrokerReady, emitSentinel, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import type { opencodeConnector as connectorType } from "../src/extension.js";
import { compactOpenCode2 } from "../src/compact2.js";
import { listOpenCode2ModelChoices } from "../src/model-choices2.js";
import { opencodeNative2 } from "../src/native2.js";
import { privateOpenCodeApi } from "../src/opencode2-http.js";

const bundle = new URL("../dist/index.js", import.meta.url).href;
const { opencodeConnector } = await import(bundle) as { opencodeConnector: typeof connectorType };

const brokerBin = process.env.NATS_SERVER_BIN || "nats-server";
const configuredBin = process.env.COTAL_OPENCODE_BIN || process.env.OPENCODE_BIN;
const bin = configuredBin ? resolve(configuredBin) : "opencode";
const expectedVersion = process.env.COTAL_OPENCODE_VERSION || "2.4.3";
const refuseInstructions = process.argv.includes("--instruction-404");
const commandFirst = process.argv.includes("--command-first");
const personaMarker = "The violet compass points to Wednesday.";
const defaultSystem = "You are an AI agent running in OpenCode, a coding agent harness.";
const compactSummary = [
  "## Objective\n- Answer the smoke probe.", "## Requirements\n- (none)", "## Decisions\n- (none)",
  "## Work State\n### Completed\n- Answered the earlier probes.\n### Active\n- (none)\n### Blocked\n- (none)",
  "## Next Move\n1. (none)", "## Relevant Files\n- (none)", "## Important Context\n- (none)",
].join("\n\n");
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];

async function until(predicate: () => unknown, label: string, ms = 20_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (predicate()) return;
  throw new Error(`Timed out: ${label}`);
}

// Invoke the real plugin tool on each DM, then finish the turn once the tool result comes back.
type ModelRequest = { model: string; messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] };

function instructionContext({ messages }: ModelRequest): string {
  const firstUser = messages.findIndex((message) => message.role === "user");
  return firstUser < 0 ? "" : JSON.stringify(messages.slice(0, firstUser).filter((message) => message.role === "system"));
}

function isCompactionRequest({ messages }: ModelRequest): boolean {
  const prompt = messages.at(-1);
  return prompt?.role === "user" && JSON.stringify(prompt).includes("Return only the structured summary in the requested format");
}

function modelFixture(requests: ModelRequest[]) {
  return createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") return void res.writeHead(404).end();
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as ModelRequest;
    requests.push(body);
    const user = body.messages.findLast((message) => message.role === "user");
    const marker = /IDLE_PROBE_[A-Z]+/.exec(JSON.stringify(user ?? {}))?.[0];
    const compaction = isCompactionRequest(body);
    const reply = !compaction && marker && body.messages.at(-1)?.role === "user" &&
      body.tools?.some((tool) => tool.function.name === "execute");
    const system = instructionContext(body);
    const hasInstructions = system.includes(defaultSystem) && system.includes("You are connected to the Cotal mesh") &&
      system.split(personaMarker).length === 2;
    const args = JSON.stringify({ to: "observer", text: `ack ${marker}${hasInstructions && marker === "IDLE_PROBE_BEFORE" ? `: ${personaMarker}` : ""}` });
    const delta = reply ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${marker}`, type: "function",
      function: { name: "execute", arguments: JSON.stringify({ code: `return await tools.cotal_dm(${args})` }) } }] }
      : { role: "assistant", content: compaction ? compactSummary : "done" };
    const base = { id: "chatcmpl_idle_smoke", object: "chat.completion.chunk", created: 1, model: body.model };
    const frame = (part: unknown, finish_reason: string | null) =>
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: part, finish_reason }] })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(frame(delta, null) + frame({}, reply ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  });
}

/** Edit a private copy of the exact bundle the real launcher would load. */
function prepareReload(env: NodeJS.ProcessEnv, root: string): string {
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!) as { plugin: [string] };
  const plugin = join(root, "plugin");
  cpSync(config.plugin[0], plugin, { recursive: true });
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...config, plugin: [plugin] });
  const entry = join(plugin, "index.js");
  // Wrap only the scratch bundle. OpenCode invokes the same setup and cleanup callbacks as usual.
  appendFileSync(entry, `
const originalSetup = plugin_entry_default.setup;
plugin_entry_default.setup = async (context) => {
  const started = Date.now();
  const cleanup = await originalSetup(context);
  if (!cleanup) return cleanup;
  const finished = globalThis[Symbol.for("cotal.idle-smoke.cleanup-complete")];
  if (finished !== undefined) {
    console.error("[idle-smoke] reload setup complete: gap_ms=" + (started - finished) +
      " total_ms=" + (Date.now() - finished));
  }
  return async () => {
    await cleanup();
    globalThis[Symbol.for("cotal.idle-smoke.cleanup-complete")] = Date.now();
  };
};
`);
  if (refuseInstructions) appendFileSync(entry, `
const originalFetch = globalThis.fetch;
globalThis.fetch = (input, init) =>
  init?.method === "PUT" && String(input).includes("/instructions/entries/")
    ? Promise.resolve(new Response(null, { status: 404 }))
    : originalFetch(input, init);
`);
  return entry;
}

async function main(): Promise<void> {
  const root = mkdtempSync(join("/var/tmp", `${SMOKE_BROKER_TOKEN}oc2-idle-`));
  const cwd = join(root, "work");
  mkdirSync(cwd);
  const env = {
    PATH: process.env.PATH, HOME: root, USERPROFILE: root, TMPDIR: root, TMP: root, TEMP: root,
    XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state"),
    COTAL_HOME: join(root, ".cotal"), COTAL_SERVE_HEADLESS: "1", COTAL_OPENCODE_BIN: bin,
    DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_PRINT_LOGS: "1",
    OPENCODE_SERVER_PASSWORD: "idle-smoke-password", OPENCODE_SERVER_USERNAME: "opencode",
  };
  const port = await freePort();
  const servers = `nats://127.0.0.1:${port}`;
  const space = "oc2-idle";
  const broker = spawn(brokerBin, ["-js", "-n", SMOKE_BROKER_TOKEN, "-a", "127.0.0.1", "-p", String(port), "-sd", join(root, "js")], { stdio: "ignore" });
  const release = teardownOnSignal(broker, root);
  const requests: ModelRequest[] = [];
  const model = modelFixture(requests);
  const observer = new CotalEndpoint({ space, servers, card: { name: "observer", kind: "agent", id: "observer" }, channels: [] });
  observer.on("error", console.error);
  const replies: string[] = [];
  observer.on("message", (msg, _delivery, meta) => {
    if (meta.kind !== "dm" || meta.historical || msg.from.name !== "idle_seat") return;
    for (const part of msg.parts) if (part.kind === "text") replies.push(part.text);
  });
  let seat: ChildProcess | undefined;
  let artifacts: readonly string[] = [];
  let output = "";
  try {
    const version = execFileSync(bin, ["--version"], { cwd, env, encoding: "utf8" }).trim();
    assert.equal(version.replace(/^(?:opencode\s+)?v?/i, ""), expectedVersion);
    console.log(`${bin} --version: ${version}`);
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const modelPort = (model.address() as { port: number }).port;
    writeFileSync(join(cwd, "opencode.json"), JSON.stringify({
      experimental: { location_idle_timeout: "1 second" },
      provider: { smoke: { npm: "@ai-sdk/openai-compatible", name: "Smoke", options: { baseURL: `http://127.0.0.1:${modelPort}/v1` },
        models: {
          echo: { name: "Echo", tool_call: true, limit: { context: 16384, output: 2048 } },
          alternate: { name: "Alternate", tool_call: true, limit: { context: 16384, output: 2048 } },
        } } },
      small_model: "smoke/echo",
      model: "smoke/echo",
      command: { "persona-check": { template: "IDLE_PROBE_BEFORE: What sentence does your persona ask you to remember?" } },
    }));
    await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
    await seedChannelRegistry({ servers, space, file: { defaults: { replay: false }, channels: {} } });
    await observer.start();
    // Launch artifacts follow tmpdir(), so pin that before the connector creates any.
    process.env.TMPDIR = root;
    const configPath = join(root, "persona.md");
    writeFileSync(configPath, `---\nname: idle_seat\n---\nRemember this sentence: ${personaMarker}\n`);
    const launch = opencodeConnector.buildLaunch({ name: "idle_seat", id: "idle_seat", space, servers, workspaceRoot: root,
      events: false, model: "smoke/echo", configPath, lifecycleUid: mintLifecycleUid(),
      ...(refuseInstructions ? { prompt: "This kickoff must never reach the model." } : {}) });
    artifacts = launch.artifacts ?? [];
    const childEnv = { ...launch.env, ...env };
    const pluginEntry = prepareReload(childEnv, root);
    seat = spawn(launch.command, launch.args, { cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    const child = seat;
    for (const stream of [seat.stdout!, seat.stderr!]) stream.on("data", (chunk) => { output += String(chunk); });
    const handshake = () => /\[cotal-serve\] (.+)/.exec(output)?.[1];
    const row = () => observer.getRoster().find((presence) => presence.card.name === "idle_seat" && presence.status !== "offline");
    if (refuseInstructions) {
      await until(() => child.exitCode !== null || handshake(), "instruction refusal", 40_000);
      assert.equal(child.exitCode, 1);
      assert.match(output, /OpenCode .*instructions could not be given.*404/i);
      assert.ok(!handshake() && !row(), "a refused seat never becomes ready or joins the roster");
      assert.equal(requests.length, 0, "a refused seat never calls the model");
      return;
    }
    await until(() => (handshake() && row()) || child.exitCode !== null, "seat boot", 40_000);
    assert.ok(handshake() && row(), "seat joined the roster");
    const { port: servePort, session } = JSON.parse(handshake()!) as { port: number; session: string };
    const auth = `Basic ${Buffer.from(`opencode:${env.OPENCODE_SERVER_PASSWORD}`).toString("base64")}`;
    const api = (path: string, method = "GET", body?: object) => fetch(`http://127.0.0.1:${servePort}${path}`, {
      method, headers: { authorization: auth, "content-type": "application/json" },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    async function dm(marker: string) {
      await observer.unicast(row()!.card.id, `${marker}: What sentence does your persona ask you to remember?`);
      try { await until(() => replies.includes(`ack ${marker}`), `${marker} DM reply`); }
      catch (error) {
        console.error(await (await api(`/api/session/${session}/message`)).text());
        throw error;
      }
      await until(() => row()?.status === "idle", `${marker} turn completed`);
      console.log(`roster=idle_seat DM="ack ${marker}" session=${session}`);
    }
    function assertInstructions(marker: string, modelID: string) {
      const request = requests.find(({ messages, tools }) => tools?.some((tool) => tool.function.name === "execute") &&
        JSON.stringify(messages.findLast((message) => message.role === "user") ?? {}).includes(marker));
      assert.ok(request, `the model received ${marker}`);
      assert.equal(request.model, modelID);
      const system = instructionContext(request);
      assert.ok(system.includes(defaultSystem), "OpenCode's default system text still reaches the model");
      assert.ok(system.includes("You are connected to the Cotal mesh"), "the shared briefing reaches the model");
      assert.equal(system.split(personaMarker).length - 1, 1, "the persona reaches the model once before the user message");
    }
    if (commandFirst) {
      const catalog = await api("/api/command");
      assert.ok(catalog.ok, `OpenCode returned the command catalog: ${catalog.status}`);
      const result = await api(`/api/session/${session}/command`, "POST", { name: "persona-check", text: "" });
      assert.ok(result.ok, `OpenCode accepted the first command: ${result.status}`);
    } else await observer.unicast(row()!.card.id, "IDLE_PROBE_BEFORE: What sentence does your persona ask you to remember?");
    await until(() => replies.some((reply) => reply.startsWith("ack IDLE_PROBE_BEFORE")), "first turn reply");
    assertInstructions("IDLE_PROBE_BEFORE", "echo");
    assert.ok(replies.includes(`ack IDLE_PROBE_BEFORE: ${personaMarker}`), "the first turn answers with the persona marker");
    if (commandFirst) return;
    await until(() => row()?.status === "idle", "first turn completed");
    const switched = await api(`/api/session/${session}/model`, "POST", { model: { providerID: "smoke", id: "alternate" } });
    assert.equal(switched.status, 204);
    await dm("IDLE_PROBE_SWITCHED");
    assertInstructions("IDLE_PROBE_SWITCHED", "alternate");
    const native = privateOpenCodeApi(`http://127.0.0.1:${servePort}`, auth);
    const signal = AbortSignal.timeout(100_000);
    const rootSession = () => ({ id: session, directory: cwd });
    const { dispatcher } = opencodeNative2({ api: native, version, signal, profileOwned: true,
      session: () => session, sessionReady: async () => session, localDirectory: () => cwd, running: () => false });
    assert.equal((await dispatcher.read({ kind: "sessions", limit: 1 })).items.length, 1);
    console.log("native controls: the real server returned the owned session");
    const models = await listOpenCode2ModelChoices(native, rootSession, signal);
    assert.ok(models.some(({ model }) => model === "smoke/echo") && models.some(({ model }) => model === "smoke/alternate"));
    console.log("model choices: both configured models were listed");
    const fork = (request: Record<string, unknown>, maxReplyBytes: number) => controlCall(launch.control!,
      { op: "fork-source", directory: cwd, ...request }, { timeoutMs: 8_000, maxReplyBytes }).then(text => JSON.parse(text));
    const source = await fork({}, 1024);
    assert.equal(source.ok, true);
    assert.equal(source.sessionId, session);
    const capture = await fork({ revision: source.revision }, 2_900_000);
    assert.ok(capture.ok && capture.revision === source.revision && capture.snapshot);
    console.log("fork source: the running seat returned the snapshot for the prepared revision");
    const beforeCompact = requests.length;
    assert.equal((await compactOpenCode2(native, () => session, signal)).output, "Conversation compacted.");
    console.log("Compact: the real server confirmed completion");
    await until(() => requests.slice(beforeCompact).some(isCompactionRequest), "the model received the compaction summary prompt");
    const compactDeadline = Date.now() + 20_000;
    for (;;) {
      const state = await api(`/api/session/${session}/context`);
      assert.ok(state.ok, `OpenCode returned the session context: ${state.status}`);
      const { data } = await state.json() as { data: { type?: string; status?: string }[] };
      if (data.some((message) => message.type === "compaction" && message.status === "completed")) break;
      assert.ok(Date.now() < compactDeadline, "OpenCode completed compaction before the next turn");
      await sleep(100);
    }
    await dm("IDLE_PROBE_COMPACTED");
    assertInstructions("IDLE_PROBE_COMPACTED", "alternate");
    // The binary sweeps every minute. No requests or session traffic during this window.
    await sleep(65_000);
    const evicted = output.split("\n").find((line) => line.includes('message="location services evicted"') && line.includes(cwd));
    if (evicted) {
      console.log(evicted);
      await until(() => !row() || child.exitCode !== null, "evicted seat leaves the mesh");
    }
    const alive = child.exitCode === null && child.signalCode === null;
    console.log(`after idle: roster=${row() ? "idle_seat" : "absent"} launcher pid=${child.pid} alive=${alive}`);
    if (evicted && !row() && alive) {
      const response = await api("/api/debug/location");
      console.log(`offline seat still serving HTTP ${response.status}: ${await response.text()}`);
    }
    assert.ok(!evicted && row() && alive, "idle expiry must leave the seat available on the mesh");
    await dm("IDLE_PROBE_AFTER");

    appendFileSync(pluginEntry, `
console.error("[idle-smoke] plugin revision loaded");
process.once("exit", () => {
  const cleared = !Object.hasOwn(globalThis, Symbol.for("cotal.opencode2.launch"));
  console.error("[idle-smoke] launch custody cleared=" + cleared);
});
`);
    await until(() => (output.match(/\[cotal-session\]/g)?.length ?? 0) >= 2, "OpenCode reloaded the edited plugin");
    assert.match(output, /\[idle-smoke\] plugin revision loaded/);
    const timing = output.match(/\[idle-smoke\] reload setup complete: gap_ms=\d+ total_ms=\d+/);
    assert.ok(timing, "reload setup timing was recorded");
    console.log(timing[0]);
    assert.doesNotMatch(output, /COTAL_CONTROL_SOCKET is set but no control key could be resolved/, "the edited module must reuse launch custody without fallback");
    assert.deepEqual([...output.matchAll(/\[cotal-session\] (\S+)/g)].map((match) => match[1]), [session, session]);
    await until(row, "reloaded plugin rejoined the mesh");
    // Let the original grace expire: setup must have cancelled the exit timer.
    await sleep(6_000);
    assert.equal(child.exitCode, null, "reload must keep the original launcher alive");
    await dm("IDLE_PROBE_RELOADED");

    const response = await api(`/api/debug/location?directory=${encodeURIComponent(cwd)}`, "DELETE");
    assert.equal(response.status, 204, "OpenCode must accept the explicit location eviction");
    await until(() => child.exitCode !== null && !row(), "explicit location disposal exits the seat and removes presence");
    assert.equal(child.exitCode, 1);
    assert.match(output, /OpenCode unloaded the Cotal plugin without a replacement; the seat is exiting/);
    assert.match(output, /\[idle-smoke\] launch custody cleared=true/);
    console.log(`explicit location disposal: roster=absent launcher pid=${child.pid} exit=${child.exitCode}`);
  } catch (error) {
    console.error(output.slice(-20000));
    throw error;
  } finally {
    if (seat) await killAndAwaitExit(seat);
    await observer.stop();
    model.closeAllConnections();
    model.close();
    await killAndAwaitExit(broker);
    release();
    for (const artifact of artifacts) rmSync(artifact, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

await main();
emitSentinel({ passed: refuseInstructions || commandFirst ? 1 : 7, failed: 0 });
