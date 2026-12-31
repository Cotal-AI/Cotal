/** A real OpenCode CLI, private mesh and loopback model. Set COTAL_OPENCODE_BIN and
 * COTAL_OPENCODE_VERSION to test a specific build. Run: pnpm smoke:opencode2-idle:live.
 *
 * With --native-helper-shell, compare native subagent shell access with and without a persona deny.
 *
 * With --reload-model-pin, exercise retained-root resolution against a real unpinned session.
 *
 * With --config-write-reload=<variant> an idle seat gets one write to a config file of the cell's own temp root. The plugins variant adds a plugin entry ahead of the
 * launcher's plugin, so OpenCode sets the launcher's plugin up again: four cells. Every other variant leaves the plugin list alone: three cells say that OpenCode saw
 * the write (its watch armed and a pass over its plugin list), that the plugin is not set up again, and that the seat is unchanged. A write OpenCode did not see reads
 * NOT REACHED. The second cell is a window, 26 seconds after the write, and not a proof for all time. It is credible because the plugins variant sets the plugin up
 * again inside the same window.
 *
 * With --location-reload=<idle|held> the suite asks the real seat to reload every loaded location (POST /api/location/reload) and measures the order of the plugin's
 * setup and cleanup lines after it. The held variant first leaves one session step waiting at the model, so the old location is borrowed while the new one boots.
 * The order is printed and not graded: overlapped=true or overlapped=false is the answer. Two cells grade that the reload reached the plugin and that the seat stays
 * on the mesh with its launcher running, which is what a reload must leave whatever the order. */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { CotalEndpoint, isReachable, mintLifecycleUid, parseAgentFileSource, seedChannelRegistry } from "@cotal-ai/core";
import { controlCall } from "@cotal-ai/core/control-exchange";
import { awaitBrokerReady, emitSentinel, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import type { opencodeConnector as connectorType } from "../src/extension.js";
import { compactOpenCode2 } from "../src/compact2.js";
import { listOpenCode2ModelChoices } from "../src/model-choices2.js";
import { activeSessionsOf } from "../src/native-idle.js";
import { openCodeLocation } from "../src/native-writes2.js";
import { claimManagedWake, managedWakeResult } from "../src/managed-wake.js";
import type { OpenCode2MessagePage } from "../src/agui-source2.js";
import { opencodeNative2 } from "../src/native2.js";
import { privateOpenCodeApi } from "../src/opencode2-http.js";
import { resolveOpencode2Root } from "../src/opencode2-launch.js";
import { nativeHelperTool, observeNativeHelperShell, ToolResultTimeout } from "./_native-helper-shell.js";

const bundle = new URL("../dist/index.js", import.meta.url).href;
const { opencodeConnector } = await import(bundle) as { opencodeConnector: typeof connectorType };

const brokerBin = process.env.NATS_SERVER_BIN || "nats-server";
const configuredBin = process.env.COTAL_OPENCODE_BIN || process.env.OPENCODE_BIN;
const bin = configuredBin ? resolve(configuredBin) : "opencode";
const nativeHelperShell = process.argv.includes("--native-helper-shell");
const expectedVersion = process.env.COTAL_OPENCODE_VERSION || (nativeHelperShell ? "2.6.7" : "2.4.3");
if (nativeHelperShell && expectedVersion !== "2.6.7" && expectedVersion !== "2.4.3") {
  throw new Error("--native-helper-shell requires OpenCode 2.4.3 or 2.6.7");
}
const refuseInstructions = process.argv.includes("--instruction-404");
const commandFirst = process.argv.includes("--command-first");
const reloadModelPin = process.argv.includes("--reload-model-pin");
const managedWakeReceipt = process.argv.includes("--managed-wake-receipt");
const configWriteVariant = process.argv.find((arg) => arg.startsWith("--config-write-reload"))?.split("=")[1];
const configWrite = process.argv.some((arg) => arg.startsWith("--config-write-reload"));
if (configWrite && configWriteVariant !== undefined && !["same", "global", "project", "rename", "mcp", "plugins"].includes(configWriteVariant)) throw new Error("--config-write-reload takes no value, or =same, =global, =project, =rename, =mcp or =plugins");
const locationReloadVariant = process.argv.find((arg) => arg.startsWith("--location-reload"))?.split("=")[1];
const locationReload = process.argv.some((arg) => arg.startsWith("--location-reload"));
if (locationReload && (configWrite || !["idle", "held"].includes(locationReloadVariant ?? ""))) throw new Error("--location-reload takes =idle or =held, and not with --config-write-reload");
let result = configWrite || locationReload || reloadModelPin || nativeHelperShell || managedWakeReceipt ? { passed: 0, failed: 0 } : { passed: refuseInstructions || commandFirst ? 1 : 7, failed: 0 };
const personaMarker = "The violet compass points to Wednesday.";
const defaultSystem = "You are an AI agent running in OpenCode, a coding agent harness.";
const compactSummary = [
  "## Objective\n- Answer the smoke probe.", "## Requirements\n- (none)", "## Decisions\n- (none)",
  "## Work State\n### Completed\n- Answered the earlier probes.\n### Active\n- (none)\n### Blocked\n- (none)",
  "## Next Move\n1. (none)", "## Relevant Files\n- (none)", "## Important Context\n- (none)",
].join("\n\n");
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
/** The model's answer to the IDLE_PROBE_HELD turn waits here, so that one session step stays running while the cell asks for a location reload. */
let openHeld: () => void = () => {};
const heldGate = new Promise<void>((resolve) => { openHeld = resolve; });

async function until(predicate: () => unknown, label: string, ms = 20_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (predicate()) return;
  throw new Error(`Timed out: ${label}`);
}

// Invoke the real plugin tool on each DM, then finish the turn once the tool result comes back. On IDLE_PROBE_CODE, try the same tool from OpenCode's code tool.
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
    if (marker === "IDLE_PROBE_HELD") await heldGate;
    const compaction = isCompactionRequest(body);
    const tool = marker === "IDLE_PROBE_CODE" ? "execute" : "cotal_dm";
    const reply = !compaction && marker && body.messages.at(-1)?.role === "user" &&
      body.tools?.some((offered) => offered.function.name === tool);
    const system = instructionContext(body);
    const hasInstructions = system.includes(defaultSystem) && system.includes("You are connected to the Cotal mesh") &&
      system.split(personaMarker).length === 2;
    const args = JSON.stringify({ to: "observer", text: `ack ${marker}${hasInstructions && marker === "IDLE_PROBE_BEFORE" ? `: ${personaMarker}` : ""}` });
    const code = `try { return "CODE_RAN:answered " + JSON.stringify(await tools.cotal_dm(${args})); } catch (error) { return "CODE_RAN:refused " + String(error); }`;
    const call = nativeHelperShell ? nativeHelperTool(body) : reply
      ? { id: `call_${marker}`, name: tool, args: tool === "execute" ? { code } : JSON.parse(args) } : undefined;
    const delta = call ? { role: "assistant", tool_calls: [{ index: 0, id: call.id, type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
      : { role: "assistant", content: compaction ? compactSummary : "done" };
    const base = { id: "chatcmpl_idle_smoke", object: "chat.completion.chunk", created: 1, model: body.model };
    const frame = (part: unknown, finish_reason: string | null) =>
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: part, finish_reason }] })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(frame(delta, null) + frame({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n");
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
  console.error("[idle-smoke] setup called at=" + started);
  // Observer only: its own subscription, started once, counts a location.shutdown of this seat's own directory and workspace. It reads nothing the plugin receives and returns nothing to it.
  const watching = Symbol.for("cotal.idle-smoke.shutdown-watch");
  const own = context.location;
  if (!globalThis[watching] && own && context.event && typeof context.event.subscribe === "function") {
    globalThis[watching] = true;
    void (async () => {
      try {
        for await (const ev of context.event.subscribe({ types: ["location.shutdown"] })) {
          const at = ev.location;
          if (at && at.directory === own.directory && (at.workspaceID ?? "") === (own.workspaceID ?? "")) console.error("[idle-smoke] location shutdown seen at=" + Date.now());
        }
      } catch { /* an observer that ends says nothing */ }
    })();
  }
  const cleanup = await originalSetup(context);
  if (!cleanup) { console.error("[idle-smoke] setup returned no cleanup"); return cleanup; }
  const finished = globalThis[Symbol.for("cotal.idle-smoke.cleanup-complete")];
  if (finished !== undefined) {
    console.error("[idle-smoke] reload setup complete: gap_ms=" + (started - finished) +
      " total_ms=" + (Date.now() - finished));
  }
  return async () => {
    console.error("[idle-smoke] cleanup called");
    await cleanup();
    globalThis[Symbol.for("cotal.idle-smoke.cleanup-complete")] = Date.now();
    console.error("[idle-smoke] cleanup complete");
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

async function main(denyShell = false): Promise<void> {
  const root = mkdtempSync(join("/var/tmp", `${SMOKE_BROKER_TOKEN}oc2-idle-`));
  const cwd = join(root, "work");
  mkdirSync(cwd);
  // The launcher drops what OpenCode's server says once the agent is running, so this script starts OpenCode and copies its stderr to a file.
  const logged = join(root, "logged"), serverLog = join(logged, "server.log"), loggedBin = join(logged, "opencode");
  mkdirSync(logged);
  writeFileSync(serverLog, "");
  writeFileSync(loggedBin, `#!/usr/bin/env bash\nexec '${bin}' "$@" 2> >(tee -a '${serverLog}' >&2)\n`, { mode: 0o700 });
  const serverOutput = () => readFileSync(serverLog, "utf8");
  const env = {
    PATH: process.env.PATH, HOME: root, USERPROFILE: root, TMPDIR: root, TMP: root, TEMP: root,
    XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state"),
    COTAL_HOME: join(root, ".cotal"), COTAL_SERVE_HEADLESS: "1", COTAL_OPENCODE_BIN: loggedBin,
    DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_PRINT_LOGS: "1",
    OPENCODE_SERVER_PASSWORD: "idle-smoke-password", OPENCODE_SERVER_USERNAME: "opencode",
    ...(nativeHelperShell ? { OPENCODE_FLAGS: "-full_codemode" } : {}),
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
    const projectConfig = {
      experimental: { location_idle_timeout: "1 second" },
      provider: { smoke: { npm: "@ai-sdk/openai-compatible", name: "Smoke", options: { baseURL: `http://127.0.0.1:${modelPort}/v1` },
        models: {
          // The Cotal tools alone fill most of a 16k window. OpenCode compacts a full window instead of asking the model.
          echo: { name: "Echo", tool_call: true, limit: { context: 200_000, output: 2048 } },
          alternate: { name: "Alternate", tool_call: true, limit: { context: 200_000, output: 2048 } },
        } } },
      small_model: "smoke/echo",
      model: "smoke/echo",
      command: { "persona-check": { template: "IDLE_PROBE_BEFORE: What sentence does your persona ask you to remember?" } },
    };
    writeFileSync(join(cwd, "opencode.json"), JSON.stringify(projectConfig));
    // The global config file lives in this cell's own XDG_CONFIG_HOME, never in the account's real one.
    const globalConfig = join(root, "config", "opencode", "opencode.json");
    if (configWrite) {
      mkdirSync(join(root, "config", "opencode"), { recursive: true });
      writeFileSync(globalConfig, "{}\n");
    }
    await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
    await seedChannelRegistry({ servers, space, file: { defaults: { replay: false }, channels: {} } });
    await observer.start();
    if (process.argv.includes("--shared-tools")) {
      result = { passed: 0, failed: 0 };
      const { readPrivateServe } = await import("../src/private-serve.js");
      const { existsSync } = await import("node:fs");
      const { build } = await import("esbuild");
      const { fileURLToPath } = await import("node:url");
      const plugin = join(root, "test-plugin");
      await build({ entryPoints: [fileURLToPath(new URL("./_shared-tools.ts", import.meta.url))], bundle: true,
        platform: "node", format: "esm", target: "node20", outfile: join(plugin, "index.js") });
      const file = join(root, "test-pair.json");
      const received: string[] = [];
      observer.on("message", (msg, _delivery, meta) => {
        if (meta.kind !== "dm" || meta.historical) return;
        for (const part of msg.parts) if (part.kind === "text") received.push(`${msg.from.name}:${part.text}`);
      });
      const local = { ...env, PATH: process.env.PATH!, TEST_ROOT_PAIR: file, TEST_LOOPBACK_BROKER: servers,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugin: [plugin], permission: { "*": "deny", execute: "allow", cotal_dm: "allow" } }) };
      const pass = (name: string) => { result.passed++; console.log(`PASS ${name}`); };
      await readPrivateServe({ bin, env: local, cwd, port: String(await freePort()) }, async ({ url, auth }) => {
        const api = privateOpenCodeApi(url, auth);
        const { readSettledModels } = await import("../src/settled-models.js");
        const models = await readSettledModels(url, auth, 7000);
        console.log("fixture model listed", models.some((m: any) => m.providerID === "smoke" && m.modelID === "echo"));
        const plugins = await api<{data: {id?: string; state?: string; status?: string}[]}>("/api/plugin");
        console.log("fixture plugin", plugins.data.length, plugins.data.some(p => p.id === "shared-tools-test"), "setup", existsSync(file + ".ready"));
        const create = async () => {
          const response = await api<{data: {id: string}}>("/api/session", { method: "POST", body: "{}" });
          assert.ok(response.data.id);
          return response.data.id;
        };
        const a = await create(), b = await create(), other = await create();
        assert.equal(new Set([a,b,other]).size, 3);
        writeFileSync(file, JSON.stringify([a,b]), { flag: "wx", mode: 0o600 });
        pass("three native roots, only two registered");
        await until(() => ["route_a", "route_b"].every(name => observer.getRoster().some(p => p.card.name === name && p.status !== "offline")), "two agents", 4000);
        pass("both agents joined");
        const prompt = (id: string, marker: string) => api(`/api/session/${encodeURIComponent(id)}/prompt`, {
          method: "POST", body: JSON.stringify({ text: `IDLE_PROBE_${marker}` }),
        });
        await Promise.all([prompt(a,"ALPHA"), prompt(b,"BETA")]);
        await until(() => received.length >= 2, "native DMs", 4000);
        assert.deepEqual([...received].sort(), ["route_a:ack IDLE_PROBE_ALPHA", "route_b:ack IDLE_PROBE_BETA"]);
        pass("concurrent native tool calls sent from their own identities");
        await prompt(other,"UNBOUND");
        const checks = () => existsSync(file + ".checks") ? readFileSync(file + ".checks", "utf8").trim().split("\n") : [];
        await until(() => checks().includes("unbound"), "unknown root refused", 3000);
        assert.deepEqual(checks().sort(), ["returned", "returned", "unbound"]);
        pass("unregistered native root reached and was refused by the router");
        await prompt(b,"FRESH");
        await until(() => received.length >= 3, "fresh DM", 3000);
        assert.deepEqual([...received].sort(), ["route_a:ack IDLE_PROBE_ALPHA", "route_b:ack IDLE_PROBE_BETA", "route_b:ack IDLE_PROBE_FRESH"]);
        pass("fresh native tool call delivered once, no unbound delivery");
      });
      return;
    }
    // Launch artifacts follow tmpdir(), so pin that before the connector creates any.
    process.env.TMPDIR = root;
    const configPath = join(root, "persona.md");
    const persona = `---\nname: idle_seat\n${denyShell ? "launchOptions:\n  permission: {shell: deny}\n" : ""}---\nRemember this sentence: ${personaMarker}\n`;
    writeFileSync(configPath, persona);
    const launch = opencodeConnector.buildLaunch({ name: "idle_seat", id: "idle_seat", space, servers, workspaceRoot: root,
      events: false, model: "smoke/echo", configPath, lifecycleUid: mintLifecycleUid(),
      ...(nativeHelperShell ? { launchOptions: parseAgentFileSource(persona, configPath).launchOptions } : {}),
      ...(refuseInstructions ? { prompt: "This kickoff must never reach the model." } : {}) });
    artifacts = launch.artifacts ?? [];
    const childEnv = { ...launch.env, ...env };
    const pluginEntry = nativeHelperShell ? undefined : prepareReload(childEnv, root);
    seat = spawn(launch.command, launch.args, { cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    const child = seat;
    for (const stream of [seat.stdout!, seat.stderr!]) stream.on("data", (chunk) => { output += String(chunk); });
    const handshake = () => /\[cotal-serve\] (.+)/.exec(output)?.[1];
    const row = () => observer.getRoster().find((presence) => presence.card.name === "idle_seat" && presence.status !== "offline");
    if (refuseInstructions) {
      await until(() => child.exitCode !== null || handshake(), "instruction refusal", 40_000);
      assert.equal(child.exitCode, 1);
      assert.match(serverOutput(), /OpenCode .*instructions could not be given.*404/i);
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
    if (nativeHelperShell) {
      const arm = denyShell ? "deny" : "control";
      const expectedVerdict = denyShell ? "refused" : "ran";
      const { primary, helper } = await observeNativeHelperShell(api, session, arm, requests, expectedVersion === "2.4.3")
        .catch((error: unknown) => {
          const reason = error instanceof Error ? error.message : String(error);
          const observation = error instanceof ToolResultTimeout ? `; ${JSON.stringify(error.observation)}` : "";
          if (expectedVersion === "2.4.3") {
            console.error(`opencode-native-helper-shell ${arm} version=2.4.3 verdict="not measured" reason=${JSON.stringify(reason + observation)}`);
          } else if (error instanceof ToolResultTimeout) {
            console.error(`opencode-native-helper-shell ${arm} version=2.6.7 ${reason}${observation}`);
          }
          throw error;
        });
      assert.equal(primary, expectedVerdict, "primary shell control");
      if (helper === expectedVerdict) result.passed++;
      else result.failed++;
    } else if (managedWakeReceipt) {
      const statePath = join(root, "receipt-state");
      const goalId = "native-receipt-probe";
      const claim = claimManagedWake(statePath, goalId);
      assert.equal(claim.fresh, true);
      const sent = await api(`/api/session/${session}/prompt`, "POST", { id: claim.messageId, text: "Complete this local receipt probe." });
      assert.ok(sent.ok, `OpenCode native prompt: ${sent.status}`);
      const reader = privateOpenCodeApi(`http://127.0.0.1:${servePort}`, auth);
      const page = (next: string | undefined) => reader<OpenCode2MessagePage>(`/api/session/${session}/message?limit=200&${next === undefined ? "order=desc" : `cursor=${encodeURIComponent(next)}`}`);
      const untilAt = Date.now() + 20_000;
      while (await managedWakeResult(page, claim.messageId) !== "done") {
        assert.ok(Date.now() < untilAt, "the real OpenCode session did not persist the goal-linked user message and its end");
        await sleep(100);
      }
      assert.deepEqual(claimManagedWake(statePath, goalId), { messageId: claim.messageId, fresh: false });
      assert.equal((await page(undefined)).data.filter((message) => message.type === "user" && message.id === claim.messageId).length, 1);
      console.log(`  ✓ the real OpenCode session stores one native receipt for the retained goal claim (${claim.messageId})`);
      result.passed++;
      return;
    }
    if (reloadModelPin) {
      const native = privateOpenCodeApi(`http://127.0.0.1:${servePort}`, auth);
      const { data } = await native<{ data: { id: string; model?: unknown; location: { directory: string } } }>("/api/session", {
        method: "POST", body: JSON.stringify({ title: "Temporary reload fixture" }),
      });
      assert.equal(data.model, undefined);
      const launch = { config: { model: projectConfig.model, variant: "high" },
        root: Promise.resolve({ id: data.id, directory: data.location.directory }) } as Parameters<typeof resolveOpencode2Root>[0];
      const resolved = await resolveOpencode2Root(launch, native, "unused");
      assert.equal(resolved.id, data.id);
      assert.equal(resolved.model?.variant, "high");
      assert.equal(`${resolved.model?.providerID}/${resolved.model?.id}`, projectConfig.model);
      result.passed++;
      return;
    }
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
    const cell = (name: string, ok: boolean) => { result = ok ? { ...result, passed: result.passed + 1 } : { ...result, failed: result.failed + 1 }; console.log(`  ${ok ? "✓" : "✗"} ${name}`); };
    /** A location reload asked of the real seat, then the order of the plugin's setup and cleanup lines after it. With the held variant one session step is
     *  still waiting at the model, so the old location is borrowed while the new one boots. The order is printed as a closed word and is not graded; the seat is. */
    async function locationReloadCell(): Promise<void> {
      const variant = locationReloadVariant!;
      if (variant === "held") {
        await observer.unicast(row()!.card.id, "IDLE_PROBE_HELD: What sentence does your persona ask you to remember?");
        await until(() => requests.some(({ messages }) => JSON.stringify(messages.findLast((message) => message.role === "user") ?? {}).includes("IDLE_PROBE_HELD")), "the held turn reached the model");
      }
      const mark = serverOutput().length;
      const tail = () => serverOutput().slice(mark);
      const reloadedAt = Date.now();
      const status = await api("/api/location/reload", "POST").then((response) => String(response.status), () => "no answer");
      console.log(`  location reload: variant=${variant} http=${status}`);
      const sawSetup = () => until(() => tail().includes("[idle-smoke] setup called"), "a setup line after the reload", 15_000).then(() => true, () => false);
      const setupWhileHeld = await sawSetup();
      const cleanupWhileHeld = tail().includes("[idle-smoke] cleanup called");
      // A prompt sent to the new location while the held step still runs. OpenCode's prompt route waits for plugin activation, so a late answer says the new location was waiting.
      let gap = "not_applicable";
      if (variant === "held") {
        const sentAt = Date.now();
        const status = await api(`/api/session/${session}/prompt`, "POST", { text: "gap probe" }).then((response) => String(response.status), () => "no answer");
        const took = Date.now() - sentAt;
        gap = `http=${status} ms=${took} answered_within_10s=${status !== "no answer" && took < 10_000}`;
      }
      openHeld();
      const setupSeen = setupWhileHeld || await sawSetup();
      console.log(`  location reload: setup_before_the_held_step_ended=${variant === "held" ? setupWhileHeld : "not_applicable"} cleanup_started_before_the_held_step_ended=${variant === "held" ? cleanupWhileHeld : "not_applicable"}`);
      console.log(`  location reload: prompt_to_new_location ${gap}`);
      if (setupSeen) await until(() => tail().includes("[idle-smoke] cleanup complete"), "the old cleanup", 30_000).catch(() => {});
      await sleep(6_000);
      const events = tail();
      const setupAt = events.indexOf("[idle-smoke] setup called"), calledAt = events.indexOf("[idle-smoke] cleanup called"), doneAt = events.indexOf("[idle-smoke] cleanup complete");
      if (events.includes('message="location services evicted"')) {
        console.log(`  NOT REACHED: a ${variant} location reload [an idle eviction unloaded the plugin, so the reload is not the trigger]`);
        process.exitCode = 1;
        return;
      }
      if (!setupSeen) {
        console.log(`  NOT REACHED: a ${variant} location reload [the reload answered ${status} and no setup line followed within 30 s; cleanup called=${calledAt >= 0} complete=${doneAt >= 0}]`);
        process.exitCode = 1;
        return;
      }
      const order = setupAt < 0 ? "no_setup" : calledAt < 0 || setupAt < calledAt ? "setup_before_cleanup_started" : doneAt < 0 || setupAt < doneAt ? "setup_during_cleanup" : "cleanup_finished_first";
      const startedAt = /\[idle-smoke\] setup called at=(\d+)/.exec(events);
      const shutdownAt = /\[idle-smoke\] location shutdown seen at=(\d+)/.exec(events);
      const shutdownFirst = shutdownAt !== null && startedAt !== null && Number(shutdownAt[1]) <= Number(startedAt[1]);
      console.log(`  location shutdown event: shutdown_event_seen_before_second_setup=${shutdownFirst} ms_from_reload_to_shutdown_event=${shutdownAt ? Number(shutdownAt[1]) - reloadedAt : "none"} ms_from_reload_to_setup=${startedAt ? Number(startedAt[1]) - reloadedAt : "none"}`);
      console.log(`  location reload order: ${order} overlapped=${order === "setup_before_cleanup_started" || order === "setup_during_cleanup"} ms_from_reload_to_setup=${startedAt ? Number(startedAt[1]) - reloadedAt : "none"}`);
      const exitMessage = events.includes("OpenCode unloaded the Cotal plugin without a replacement") ? "unloaded_without_replacement"
        : events.includes("OpenCode did not recover the Cotal plugin after replacement failed") ? "replacement_failed" : "none";
      console.log(`  seat after: on_mesh=${!!row()} launcher_running=${child.exitCode === null} exit_code=${child.exitCode ?? "none"} connector_exit_message=${exitMessage} second_setup_returned_no_cleanup=${events.includes("[idle-smoke] setup returned no cleanup")} session_lines=${(serverOutput().match(/\[cotal-session\]/g) ?? []).length}`);
      cell(`${variant} location reload: OpenCode set the plugin up again and finished the old cleanup`, setupAt >= 0 && doneAt >= 0);
      cell(`${variant} location reload: the seat stays on the mesh and its launcher keeps running`, !!row() && child.exitCode === null);
    }
    /** An idle seat, then one write to the global config file of this cell's own temp root. Closed labels only: the output is never printed. */
    async function configWriteReload(): Promise<void> {
      const mark = serverOutput().length;
      const tail = () => serverOutput().slice(mark);
      const seen = async (pattern: RegExp, ms: number) => { try { await until(() => pattern.test(tail()), "config write marker", ms); return true; } catch { return false; } };
      // OpenCode compares the list of config files it loaded, so a changed global file starts a pass whichever key it holds.
      // same: small_model, which the project file also sets (the first arm). global: a key no other file sets.
      // project: the same changed key, written to the cell's own project opencode.json instead.
      // rename: the same changed key, staged in the global file's folder and renamed over it, as an editor or a config tool replaces a file.
      // mcp and plugins: the global file gains one MCP server entry, or one plugin entry placed ahead of the launcher's plugin.
      // Only plugins is expected to set the launcher's plugin up again; the others are expected to leave it alone.
      const variant = configWriteVariant ?? "same";
      const wroteAt = Date.now();
      if (variant === "same") writeFileSync(globalConfig, `${JSON.stringify({ small_model: "smoke/echo" })}\n`);
      else if (variant === "global") writeFileSync(globalConfig, `${JSON.stringify({ username: "reload-probe" })}\n`);
      else if (variant === "rename") {
        const staged = `${globalConfig}.staged`;
        writeFileSync(staged, `${JSON.stringify({ username: "reload-probe" })}\n`);
        renameSync(staged, globalConfig);
      } else if (variant === "mcp") {
        // mcp: one added MCP server entry, a local stdio command that is a script inside this cell's own temp root and answers nothing. No network server is named.
        const standIn = join(root, "mcp-standin.js");
        writeFileSync(standIn, "process.stdin.resume();\n");
        writeFileSync(globalConfig, `${JSON.stringify({ mcp: { "reload-probe": { type: "local", command: [process.execPath, standIn] } } })}\n`);
      } else if (variant === "plugins") {
        // plugins: one added plugin entry, a trivial local plugin folder inside this cell's own temp root, which OpenCode places ahead of the launcher's plugin.
        const ahead = join(root, "plugin-ahead");
        mkdirSync(ahead);
        writeFileSync(join(ahead, "package.json"), `${JSON.stringify({ name: "reload-probe-ahead", type: "module" })}\n`);
        writeFileSync(join(ahead, "index.js"), 'export default { id: "reload-probe-ahead", setup: async () => async () => {} };\n');
        writeFileSync(globalConfig, `${JSON.stringify({ plugin: [ahead] })}\n`);
      } else writeFileSync(join(cwd, "opencode.json"), `${JSON.stringify({ ...projectConfig, username: "reload-probe" })}\n`);
      console.log(`  config write variant: ${variant}`);
      /** Whether OpenCode's own log says it armed a watch on the folder this variant wrote to: the global config folder, or for the project variant the cell's work folder, which OpenCode watches through the entries watch of the file's parent. The word is all that is printed, never a log line. */
      const folder = variant === "project" ? cwd : "config/opencode";
      const watch = (): "armed" | "not armed" | "no log" => {
        const said = serverOutput(), lines = said.split("\n");
        if (lines.some((line) => line.includes(folder) && line.includes("watcher started"))) return "armed";
        if (said.includes("watcher backend not supported") || lines.some((line) => line.includes(folder) && line.includes("failed to subscribe"))) return "not armed";
        return "no log";
      };
      /** How many "loading plugin" lines OpenCode logged after the write. OpenCode writes one for every plugin loaded from a path on every pass over its plugin list, before it compares revisions, so the count says a pass ran and not that anything was set up again. */
      const loads = (): number => tail().split("\n").filter((line) => line.includes("loading plugin")).length;
      const reloadLine = /\[idle-smoke\] (?:cleanup called|setup called)/;
      if (variant !== "plugins") {
        // A write that leaves the plugin list alone must reach OpenCode and must not set the plugin up again. The window is 20 s plus the 6 s grace the reload arm also waits.
        await seen(reloadLine, 20_000);
        await sleep(6_000);
        const events = tail();
        if (events.includes('message="location services evicted"')) {
          console.log(`  NOT REACHED: a ${variant} config write leaves the plugin alone [an idle eviction unloaded the plugin, so the write is not the trigger]`);
          process.exitCode = 1;
          return;
        }
        const word = watch(), count = loads();
        console.log(`  config write seen: watch=${word} plugin_load_lines=${count}`);
        if (word !== "armed" || count < 1) {
          console.log(`  NOT REACHED: a ${variant} config write leaves the plugin alone [the write was not seen by OpenCode: its watch is ${word}; plugin load lines after the write: ${count}]`);
          process.exitCode = 1;
          return;
        }
        cell(`${variant} config write: OpenCode saw the write, with its watch armed and a pass over its plugin list`, true);
        cell(`${variant} config write: the plugin is not set up again within the window`, !reloadLine.test(events));
        const sessions = [...serverOutput().matchAll(/\[cotal-session\] (\S+)/g)].map((match) => match[1]);
        console.log(`  seat: session_lines=${sessions.length} same_session=${sessions.join() === session} on_mesh=${!!row()} launcher_running=${child.exitCode === null}`);
        cell(`${variant} config write: the seat keeps its session, stays on the mesh and its launcher keeps running`, sessions.join() === session && !!row() && child.exitCode === null);
        return;
      }
      if (!await seen(/\[idle-smoke\] (?:cleanup called|setup called)/, 20_000)) {
        console.log(`  NOT REACHED: a ${variant} config write reloads the plugin [OpenCode 2.4.3 neither unloaded nor set up the plugin within 20 s of the write; its watch on the global config folder is ${watch()}; plugin load lines after the write: ${loads()}]`);
        process.exitCode = 1;
        return;
      }
      console.log(`  global config watch: ${watch()}`);
      if (tail().includes('message="location services evicted"')) {
        console.log(`  NOT REACHED: a ${variant} config write reloads the plugin [an idle eviction unloaded the plugin, so the write is not the trigger]`);
        process.exitCode = 1;
        return;
      }
      await seen(/\[idle-smoke\] cleanup complete/, 30_000);
      await sleep(6_000);
      const events = tail();
      const setupAt = events.indexOf("[idle-smoke] setup called"), doneAt = events.indexOf("[idle-smoke] cleanup complete");
      const gap = /\[idle-smoke\] reload setup complete: gap_ms=(-?\d+) total_ms=(\d+)/.exec(events);
      // Milliseconds from the write to the first setup line, so the window's margin is a number: the window is 26 000.
      const firstSetup = /\[idle-smoke\] setup called at=(\d+)/.exec(events);
      const sinceWrite = firstSetup ? Number(firstSetup[1]) - wroteAt : undefined;
      console.log(`  config write reload: setup_called=${setupAt >= 0} cleanup_complete=${doneAt >= 0} setup_after_cleanup=${setupAt > doneAt && doneAt >= 0} gap_ms=${gap?.[1] ?? "none"} total_ms=${gap?.[2] ?? "none"} plugin_load_lines=${loads()} ms_from_write_to_setup=${sinceWrite ?? "none"}`);
      cell("config write reload: OpenCode sets the plugin up again after the old cleanup has completed", setupAt > doneAt && doneAt >= 0);
      cell("config write reload: the replacement keeps the original session", [...serverOutput().matchAll(/\[cotal-session\] (\S+)/g)].map((match) => match[1]).join() === [session, session].join());
      cell("config write reload: the seat is on the mesh again", !!row());
      cell("config write reload: the launcher is still running after the exit grace", child.exitCode === null);
    }
    function assertInstructions(marker: string, modelID: string) {
      const request = requests.find(({ messages, tools }) => tools?.some((tool) => tool.function.name === "cotal_dm") &&
        JSON.stringify(messages.findLast((message) => message.role === "user") ?? {}).includes(marker));
      assert.ok(request, `the model received ${marker}`);
      assert.equal(request.model, modelID);
      const system = instructionContext(request);
      assert.ok(system.includes(defaultSystem), "OpenCode's default system text still reaches the model");
      assert.ok(system.includes("You are connected to the Cotal mesh"), "the shared briefing reaches the model");
      assert.equal(system.split(personaMarker).length - 1, 1, "the persona reaches the model once before the user message");
    }
    /** Every Cotal tool is kept out of OpenCode's code tool, so code that calls one is refused and nothing is sent. */
    async function codeToolSendsNothing(): Promise<void> {
      const { tools } = requests.findLast((request) => request.tools?.some((tool) => tool.function.name === "cotal_dm"))!;
      if (!tools!.some((tool) => tool.function.name === "execute")) return console.log("code tool: OpenCode offers none, so no code can call a Cotal tool");
      await observer.unicast(row()!.card.id, "IDLE_PROBE_CODE: Answer from the code tool.");
      const answer = () => requests.find(({ messages }) => messages.at(-1)?.role === "tool" &&
        JSON.stringify(messages.findLast((message) => message.role === "user")).includes("IDLE_PROBE_CODE"))?.messages.at(-1);
      await until(answer, "the code tool answered");
      await until(() => row()?.status === "idle", "code tool turn completed");
      const text = JSON.stringify(answer());
      console.log(`code tool: ${text}`);
      assert.match(text, /CODE_RAN:refused .*cotal_dm/, "the code ran and its call of cotal_dm was refused by name");
      assert.ok(!text.includes("CODE_RAN:answered"), "no call of cotal_dm was answered");
      assert.ok(!replies.some((reply) => reply.includes("IDLE_PROBE_CODE")), "the code sent no message");
      result.passed++;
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
    if (configWrite) {
      await configWriteReload();
      return;
    }
    if (locationReload) {
      await locationReloadCell();
      return;
    }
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
    assert.ok(serverOutput().includes("loading plugin"), "OpenCode's own log lines are in the copied output");
    const evicted = serverOutput().split("\n").find((line) => line.includes('message="location services evicted"') && line.includes(cwd));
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

    appendFileSync(pluginEntry!, `
console.error("[idle-smoke] plugin revision loaded");
process.once("exit", () => {
  const cleared = !Object.hasOwn(globalThis, Symbol.for("cotal.opencode2.launch"));
  console.error("[idle-smoke] launch custody cleared=" + cleared);
});
`);
    await until(() => (serverOutput().match(/\[cotal-session\]/g)?.length ?? 0) >= 2, "OpenCode reloaded the edited plugin");
    assert.match(serverOutput(), /\[idle-smoke\] plugin revision loaded/);
    const timing = serverOutput().match(/\[idle-smoke\] reload setup complete: gap_ms=\d+ total_ms=\d+/);
    assert.ok(timing, "reload setup timing was recorded");
    console.log(timing[0]);
    assert.doesNotMatch(serverOutput(), /COTAL_CONTROL_SOCKET is set but no control key could be resolved/, "the edited module must reuse launch custody without fallback");
    assert.deepEqual([...serverOutput().matchAll(/\[cotal-session\] (\S+)/g)].map((match) => match[1]), [session, session]);
    await until(row, "reloaded plugin rejoined the mesh");
    // Let the original grace expire: setup must have cancelled the exit timer.
    await sleep(6_000);
    assert.equal(child.exitCode, null, "reload must keep the original launcher alive");
    await dm("IDLE_PROBE_RELOADED");
    await codeToolSendsNothing();

    // The roster can still show the idle state from before the last turn. A turn that is running opens the removed location again, and the seat stays.
    const turnRuns = async () => session in activeSessionsOf(await native("/api/session/active"))!;
    const settling = Date.now();
    while (await turnRuns()) { assert.ok(Date.now() < settling + 20_000, "OpenCode ended the last turn"); await sleep(100); }
    console.log(`location removal: the last turn ended after another ${Date.now() - settling} ms`);
    const response = await api(openCodeLocation("/api/debug/location", cwd), "DELETE");
    assert.equal(response.status, 204, "OpenCode must accept the explicit location eviction");
    await until(() => child.exitCode !== null && !row(), "explicit location disposal exits the seat and removes presence");
    assert.equal(child.exitCode, 1);
    assert.match(serverOutput(), /OpenCode unloaded the Cotal plugin without a replacement; the seat is exiting/);
    assert.match(serverOutput(), /\[idle-smoke\] launch custody cleared=true/);
    console.log(`explicit location disposal: roster=absent launcher pid=${child.pid} exit=${child.exitCode}`);
  } catch (error) {
    if (!reloadModelPin) console.error(`${output}\n${serverOutput().slice(-20000)}`);
    throw error;
  } finally {
    openHeld();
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
if (nativeHelperShell) await main(true);
if (result.failed) process.exitCode = 1;
emitSentinel(result);
