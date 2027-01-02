/** Which Cotal tools a real OpenCode 2 offers its model while the agent's live rights change. The hosted fixture of
 *  implementations/auth/smoke/hosted-live-manager.smoke.ts supplies the broker, the services and the owner's edits. The program is
 *  the one COTAL_OPENCODE_BIN names, started by the shipped launcher, with a loopback model that records every request. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { discardLaunchArtifacts, type UserAuthLaunch } from "@cotal-ai/core";
import { killAndAwaitExit } from "@cotal-ai/smoke-kit";
import type { opencodeConnector as connectorType } from "../src/extension.js";

type Target = { owner: string; actor: string; lifecycleUid: string };
type Edit = { expectedRevision: number; operationId: string } & (
  { kind: "add"; rights: { kind: "capability"; capability: "spawn" | "run" }[]; expiresAt: number } |
  { kind: "remove"; grantId: string }
);
export interface ToolListFixture {
  space: string; servers: string; managerInstanceId: string; target: Target;
  userAuth: UserAuthLaunch; env: Record<string, string>;
  review(target: Target): Promise<{ revision: number }>;
  edit(target: Target, edit: Edit): Promise<{ revision: number; grantId?: string }>;
  observe(target: Target): Promise<{ serverId: string; cid: number }[]>;
}
type ModelRequest = { model: string; messages: { role: string; content?: unknown }[]; tools?: { function: { name: string } }[] };

const BOOT_MS = 60_000, CHANGE_MS = 20_000, PASSWORD = "live-tool-list";

async function until<T>(probe: () => Promise<T | undefined> | T | undefined, label: string, ms: number): Promise<T> {
  const end = Date.now() + ms;
  do {
    const result = await probe();
    if (result !== undefined) return result;
    await delay(100);
  } while (Date.now() < end);
  throw new Error(`NOT REACHED: ${label}`);
}

/** The prompt that makes the model call the roster tool, once. */
const CALL_ROSTER = "CALL_THE_ROSTER_TOOL";

/** A model that keeps what it was sent. It answers with one word, and with one call of the roster tool when asked for it. */
async function recordingModel(requests: ModelRequest[]) {
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") return void res.writeHead(404).end();
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as ModelRequest;
    requests.push(body);
    const frame = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({ id: "chatcmpl_tools", object: "chat.completion.chunk",
      created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const call = body.tools?.length && body.messages.at(-1)?.role === "user" && JSON.stringify(body.messages.at(-1)).includes(CALL_ROSTER);
    const delta = call ? { role: "assistant", tool_calls: [{ index: 0, id: "call_roster", type: "function", function: { name: "cotal_roster", arguments: "{}" } }] }
      : { role: "assistant", content: "done" };
    res.end(frame(delta, null) + frame({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

export async function runOpenCodeToolList(fixture: ToolListFixture): Promise<{ passed: number; failed: number }> {
  const configured = process.env.COTAL_OPENCODE_BIN;
  assert.ok(configured, "COTAL_OPENCODE_BIN must name a qualified OpenCode 2");
  const { opencodeConnector } = await import(new URL("../dist/index.js", import.meta.url).href) as { opencodeConnector: typeof connectorType };
  const { target, space, servers } = fixture;
  const result = { passed: 0, failed: 0 };
  const cell = (name: string, ok: boolean, detail?: unknown) => {
    result[ok ? "passed" : "failed"]++;
    console.log(`${ok ? "PASS" : "FAIL"} opencode: ${name}${ok ? "" : ` ${JSON.stringify(detail)}`}`);
  };
  let { revision } = await fixture.review(target);
  const change = async (edit: Omit<Extract<Edit, { kind: "add" }>, "expectedRevision" | "operationId"> | { kind: "remove"; grantId: string }) => {
    const done = await fixture.edit(target, { ...edit, expectedRevision: revision, operationId: randomBytes(16).toString("hex") });
    revision = done.revision;
    return done.grantId;
  };
  const grant = async (capability: "spawn" | "run") => {
    const id = await change({ kind: "add", rights: [{ kind: "capability", capability }], expiresAt: Date.now() + 300_000 });
    assert.ok(id);
    return id;
  };

  const root = mkdtempSync(join(tmpdir(), "oc2-tools-"));
  const cwd = join(root, "work");
  mkdirSync(cwd);
  const requests: ModelRequest[] = [];
  const model = await recordingModel(requests);
  let seat: ChildProcess | undefined, artifacts: readonly string[] = [], output = "";
  try {
    writeFileSync(join(cwd, "opencode.json"), JSON.stringify({ model: "smoke/echo", small_model: "smoke/echo",
      provider: { smoke: { npm: "@ai-sdk/openai-compatible", name: "Smoke",
        options: { baseURL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1` },
        // The Cotal tools alone fill most of a 16k window. OpenCode compacts a full window instead of asking the model.
        models: { echo: { name: "Echo", tool_call: true, limit: { context: 200_000, output: 2048 } } } } } }));
    const runGrant = await grant("run");
    const launch = opencodeConnector.buildLaunch({ name: target.actor, space, servers, workspaceRoot: root, cwd, events: false, model: "smoke/echo",
      lifecycleUid: target.lifecycleUid, managerInstanceId: fixture.managerInstanceId, userAuth: fixture.userAuth });
    artifacts = launch.artifacts ?? [];
    seat = spawn(launch.command, launch.args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...launch.env, ...fixture.env,
      PATH: process.env.PATH, HOME: root, USERPROFILE: root, TMPDIR: tmpdir(), COTAL_HOME: process.env.COTAL_HOME,
      XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state"),
      COTAL_SERVE_HEADLESS: "1", COTAL_OPENCODE_BIN: resolve(configured), DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off", OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_SERVER_PASSWORD: PASSWORD, OPENCODE_SERVER_USERNAME: "opencode" } });
    const child = seat;
    for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => { output += String(chunk); });
    const handshake = await until(() => {
      if (child.exitCode !== null) throw new Error(`NOT REACHED: the OpenCode launcher ended with ${child.exitCode}`);
      return /\[cotal-serve\] (.+)/.exec(output)?.[1];
    }, "the OpenCode server started", BOOT_MS);
    const { port, session } = JSON.parse(handshake) as { port: number; session: string };
    const connections = await until(async () => {
      const rows = await fixture.observe(target);
      return rows.length === 1 ? rows : undefined;
    }, "the OpenCode agent joined the broker", BOOT_MS);

    let asked = 0;
    async function prompt(text: string): Promise<void> {
      const response = await fetch(`http://127.0.0.1:${port}/api/session/${encodeURIComponent(session)}/prompt`, { method: "POST",
        headers: { authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`, "content-type": "application/json" },
        body: JSON.stringify({ text }), signal: AbortSignal.timeout(15_000) });
      assert.ok(response.ok, `OpenCode answered the prompt with ${response.status}`);
    }
    /** The Cotal tools the model is offered in a turn that starts now. */
    async function offered(): Promise<string[]> {
      const marker = `TOOL_LIST_${++asked}_END`;
      await prompt(marker);
      const request = await until(() => requests.find((item) => item.tools?.length && JSON.stringify(item.messages).includes(marker)),
        "the model was asked", 20_000);
      return request.tools!.map((tool) => tool.function.name).filter((name) => name.startsWith("cotal_")).sort();
    }
    /** The first list that agrees with `wanted`, or the last one read within the time a changed right has. */
    async function settled(wanted: (names: string[]) => boolean): Promise<string[]> {
      const end = Date.now() + CHANGE_MS;
      let names = await offered();
      while (!wanted(names) && Date.now() < end) { await delay(1_000); names = await offered(); }
      return names;
    }
    const sameConnection = async () => {
      const now = await fixture.observe(target);
      return now.length === 1 && now[0]!.cid === connections[0]!.cid && now[0]!.serverId === connections[0]!.serverId;
    };

    const first = await settled((names) => names.includes("cotal_run"));
    assert.ok(first.includes("cotal_dm"), `NOT REACHED: the model is offered no Cotal tool ${JSON.stringify(first)}`);
    cell("a right the agent has when it starts is in its tool list", first.includes("cotal_run"), first);
    cell("a right it doesn't have is not", !first.includes("cotal_spawn"), first);

    const spawnGrant = await grant("spawn");
    const given = await settled((names) => names.includes("cotal_spawn"));
    cell("a right given while it runs adds its tool, on the same connection", given.includes("cotal_spawn") && await sameConnection(), given);

    await prompt(CALL_ROSTER);
    const answer = JSON.stringify(await until(() => requests.flatMap((item) => item.messages).find((message) => message.role === "tool"),
      "the roster tool answered", 20_000));
    cell("a tool of the list after that change answers a call", ["Present in", target.actor, "(you"].every((part) => answer.includes(part)), answer);

    await change({ kind: "remove", grantId: spawnGrant });
    const taken = await settled((names) => !names.includes("cotal_spawn"));
    cell("the right taken away removes only its tool, on the same connection",
      !taken.includes("cotal_spawn") && taken.includes("cotal_run") && await sameConnection(), taken);
    await change({ kind: "remove", grantId: runGrant });
  } catch (error) {
    console.error(output.slice(-20_000));
    throw error;
  } finally {
    if (seat) await killAndAwaitExit(seat);
    model.closeAllConnections();
    model.close();
    discardLaunchArtifacts([...artifacts]);
    rmSync(root, { recursive: true, force: true });
  }
  return result;
}
