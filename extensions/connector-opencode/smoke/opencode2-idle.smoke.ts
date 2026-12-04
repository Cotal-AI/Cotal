/** Real OpenCode 2.4.3, a private mesh and loopback model. Run: pnpm smoke:opencode2-idle:live. */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { CotalEndpoint, isReachable, mintLifecycleUid, seedChannelRegistry } from "@cotal-ai/core";
import { awaitBrokerReady, emitSentinel, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import type { opencodeConnector as connectorType } from "../src/extension.js";

const bundle = new URL("../dist/index.js", import.meta.url).href;
const { opencodeConnector } = await import(bundle) as { opencodeConnector: typeof connectorType };

const brokerBin = process.env.NATS_SERVER_BIN || "nats-server";
const bin = process.env.OPENCODE_BIN ? resolve(process.env.OPENCODE_BIN) : "opencode";
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];

async function until(predicate: () => unknown, label: string, ms = 20_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (predicate()) return;
  throw new Error(`Timed out: ${label}`);
}

// Invoke the real plugin tool on each DM, then finish the turn once the tool result comes back.
function modelFixture() {
  return createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") return void res.writeHead(404).end();
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as {
      model: string;
      messages: { role: string; content: unknown }[];
      tools?: { function: { name: string } }[];
    };
    const user = body.messages.findLast((message) => message.role === "user");
    const marker = /IDLE_PROBE_[A-Z]+/.exec(JSON.stringify(user ?? {}))?.[0];
    const reply = marker && body.messages.at(-1)?.role === "user" &&
      body.tools?.some((tool) => tool.function.name === "execute");
    const args = JSON.stringify({ to: "observer", text: `ack ${marker}` });
    const delta = reply ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${marker}`, type: "function",
      function: { name: "execute", arguments: JSON.stringify({ code: `return await tools.cotal_dm(${args})` }) } }] }
      : { role: "assistant", content: "done" };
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
  const model = modelFixture();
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
    assert.match(version, /^(?:opencode\s+)?v?2\.4\.3$/, "the reload smoke needs OpenCode 2.4.3");
    console.log(`${bin} --version: ${version}`);
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const modelPort = (model.address() as { port: number }).port;
    writeFileSync(join(cwd, "opencode.json"), JSON.stringify({
      experimental: { location_idle_timeout: "1 second" },
      provider: { smoke: { npm: "@ai-sdk/openai-compatible", name: "Smoke", options: { baseURL: `http://127.0.0.1:${modelPort}/v1` },
        models: { echo: { name: "Echo", tool_call: true, limit: { context: 16384, output: 2048 } } } } },
      small_model: "smoke/echo",
      model: "smoke/echo",
    }));
    await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
    await seedChannelRegistry({ servers, space, file: { defaults: { replay: false }, channels: {} } });
    await observer.start();
    // Launch artifacts follow tmpdir(), so pin that before the connector creates any.
    process.env.TMPDIR = root;
    const launch = opencodeConnector.buildLaunch({ name: "idle_seat", id: "idle_seat", space, servers, workspaceRoot: root,
      events: false, model: "smoke/echo", lifecycleUid: mintLifecycleUid() });
    artifacts = launch.artifacts ?? [];
    const childEnv = { ...launch.env, ...env };
    const pluginEntry = prepareReload(childEnv, root);
    seat = spawn(launch.command, launch.args, { cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    const child = seat;
    for (const stream of [seat.stdout!, seat.stderr!]) stream.on("data", (chunk) => { output += String(chunk); });
    const handshake = () => /\[cotal-serve\] (.+)/.exec(output)?.[1];
    const row = () => observer.getRoster().find((presence) => presence.card.name === "idle_seat" && presence.status !== "offline");
    await until(() => (handshake() && row()) || child.exitCode !== null, "seat boot", 40_000);
    assert.ok(handshake() && row(), "seat joined the roster");
    const { port: servePort, session } = JSON.parse(handshake()!) as { port: number; session: string };
    const auth = `Basic ${Buffer.from(`opencode:${env.OPENCODE_SERVER_PASSWORD}`).toString("base64")}`;
    const api = (path: string, method = "GET") => fetch(`http://127.0.0.1:${servePort}${path}`, {
      method, headers: { authorization: auth }, signal: AbortSignal.timeout(15_000),
    });
    async function dm(marker: string) {
      await observer.unicast(row()!.card.id, marker);
      try { await until(() => replies.includes(`ack ${marker}`), `${marker} DM reply`); }
      catch (error) {
        console.error(await (await api(`/api/session/${session}/message`)).text());
        throw error;
      }
      await until(() => row()?.status === "idle", `${marker} turn completed`);
      console.log(`roster=idle_seat DM="ack ${marker}" session=${session}`);
    }
    await dm("IDLE_PROBE_BEFORE");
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
emitSentinel({ passed: 4, failed: 0 });
