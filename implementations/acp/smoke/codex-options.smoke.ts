/**
 * A Codex seat's own settings in an ACP thread, end to end: a real broker, the real Codex connector
 * host (`host-main.ts`, as the manager starts it) over the stand-in app-server that answers
 * `thread/settings/update` as codex-cli 0.170.0 does (skill-command-app-server.mjs), the seat's
 * `agent` endpoint and presence, and the bridge's `cotalAgent` over `openLiveMesh`, driven by the ACP
 * SDK's own client.
 *
 *  - loading the thread shows the seat's collaboration mode as `seat.collaboration-mode`, in force
 *    `default` with Default and Plan, and its approvals and sandbox locked with one choice each;
 *  - choosing Plan reaches Codex as one `thread/settings/update` with the mode, and the reply shows
 *    Plan as the next turn's value with Default still in force;
 *  - a locked option's change is refused as invalid params, and Codex is not asked;
 *  - a mode changed at the seat's terminal (a TUI switch) moves the seat's settings counter, and the
 *    thread is sent the new mode.
 *
 * What stands in: by default the app-server is a fixture, and no manager runs, so the seat row is
 * listed by the suite. With `COTAL_ACP_CODEX_LIVE=1` the host drives the installed `codex` instead,
 * pointed at a local mock Responses endpoint so no login is needed, and the cells check what
 * `thread/settings/update` did through Codex's own `thread/settings/updated`; the terminal switch
 * runs on the fixture only, since a TUI's switch cannot be scripted on the real one.
 *
 * Run: pnpm smoke:acp-codex-options (needs nats-server on PATH).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { client, methods, PROTOCOL_VERSION, type SessionConfigOption, type SessionNotification } from "@agentclientprotocol/sdk";
import { CotalEndpoint, isReachable, mintLifecycleUid, parsePrincipalKey, seedChannelRegistry, setupSpaceStreams } from "@cotal-ai/core";
import { recordMesh } from "@cotal-ai/workspace";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, skipSuite, teardownOnSignal } from "../../../packages/smoke-kit/src/index.js";
import { cotalAgent, type HiddenSessions, type ThreadLinks } from "../src/agent.js";
import { recordedManager, startManager } from "../src/manager-start.js";
import { LaunchListsRefused, openLiveMesh, type Mesh, type SeatRow } from "@cotal-ai/workspace/owner-session";

if (process.platform === "win32") skipSuite("managed Codex agents are POSIX-only");

const { check, finish } = createSuite();
const tick = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (read: () => boolean, ms = 15_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await tick(50)) if (read()) return true;
  return read();
};
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}acp-codex-options-`));
process.env.COTAL_HOME = join(dir, "home");
const space = "acpcodexoptions";
const name = "codexopts";
const fakeLog = join(dir, "fake.log.jsonl");
const live = /^(1|true|yes|on)$/i.test(process.env.COTAL_ACP_CODEX_LIVE ?? "");
// Live: the installed codex's model provider. Every request is answered at once with OK.
const mock = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    if (!req.url?.endsWith("/responses")) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/event-stream" });
    const ev = (type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev("response.created", { response: { id: "resp" } });
    ev("response.output_item.done", { item: { type: "message", role: "assistant", id: "msg", content: [{ type: "output_text", text: "OK" }] } });
    ev("response.completed", { response: { id: "resp", usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } });
    res.end();
  });
});
mock.listen(0, "127.0.0.1");
await once(mock, "listening");
const settingsWrites = (): unknown[] => existsSync(fakeLog)
  ? readFileSync(fakeLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { method?: string; params?: unknown }).filter((e) => e.method === "thread/settings/update").map((e) => e.params)
  : [];

const port = await freePort();
const server = `nats://127.0.0.1:${port}`;
const broker = spawn(process.env.NATS_SERVER_BIN ?? "nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const release = teardownOnSignal(broker, dir);
const operator = new CotalEndpoint({ space, servers: server, card: { name: "operator", kind: "agent", id: "operator" }, channels: ["team"] });
operator.on("error", () => {});
let host: ChildProcess | undefined;
let mesh: Mesh | undefined;
const hostLog: string[] = [];
try {
  await awaitBrokerReady(() => isReachable(server), { servers: server, attempts: 100, delayMs: 50 });
  await setupSpaceStreams({ servers: server, space });
  await seedChannelRegistry({ servers: server, space, file: { defaults: { replay: false }, channels: { team: { replay: false } } } });
  recordMesh({ space, server, root: join(dir, space), mode: "open", ts: new Date().toISOString() });
  await operator.start();

  const bin = join(dir, "fake-codex");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${join(repo, "extensions/connector-codex/smoke/skill-command-app-server.mjs")}" "$@"\n`);
  chmodSync(bin, 0o755);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("COTAL_") || key.startsWith("FAKE_CODEX_")) delete env[key];
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  const harness = live
    ? {
      HOME: work, COTAL_MODEL: "mock-model",
      COTAL_CODEX_CONFIG: JSON.stringify({ model_provider: '"mock"', "model_providers.mock": `{ name = "mock", base_url = "http://127.0.0.1:${(mock.address() as { port: number }).port}/v1", wire_api = "responses", supports_websockets = false }` }),
    }
    : { COTAL_CODEX_BIN: bin, COTAL_MODEL: "fake-model", FAKE_CODEX_LOG: fakeLog };
  if (live) { delete env.CODEX_HOME; delete env.OPENAI_API_KEY; }
  host = spawn(join(repo, "node_modules/.bin/tsx"), [join(repo, "extensions/connector-codex/src/host-main.ts")], {
    cwd: work,
    detached: true,
    env: {
      ...env,
      COTAL_SPACE: space, COTAL_NAME: name, COTAL_ID: name, COTAL_SERVERS: server, COTAL_SUBSCRIBE: "team",
      COTAL_LIFECYCLE_UID: mintLifecycleUid(),
      COTAL_CODEX_HOME: join(dir, "codex"), COTAL_CODEX_TUI: "0",
      ...harness,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  host.stdout?.on("data", (d: Buffer) => hostLog.push(String(d)));
  host.stderr?.on("data", (d: Buffer) => hostLog.push(String(d)));

  const seatRow = () => operator.getRoster().find((p) => p.card.name === name);
  const up = await until(() => seatRow()?.status === "idle" && seatRow()?.agentEndpoint?.options === true, live ? 90_000 : 30_000);
  const presence = seatRow();
  const principal = presence ? parsePrincipalKey(presence.card.id) : undefined;
  if (!up || !presence?.lifecycleUid || !principal) throw new Error(`the Codex seat did not come up serving options\n${hostLog.join("").slice(-4000)}`);
  const row: SeatRow = { name, owner: principal.owner, actor: principal.actor, lifecycleUid: presence.lifecycleUid, agent: "codex", status: "idle" };
  // The installed codex names its version as it comes up and mints a UUID thread; the fixture journals and names t_skills.
  if (live) check("the seat runs the installed codex, not the fixture", !existsSync(fakeLog) && /app-server up: \S+\/\d+\.\d+\.\d+/.test(hostLog.join("")) && !hostLog.join("").includes("t_skills"), hostLog.join("").slice(-1500));

  const liveMesh = await openLiveMesh({ space, log: () => {}, stop: () => {}, startManager, recordedManager });
  const noManager = async (): Promise<never> => { throw new LaunchListsRefused("this suite runs no manager"); };
  mesh = { ...liveMesh, managers: noManager, catalogs: noManager, personas: noManager, startManager: noManager, seats: async () => ({ rows: [row], silent: [] }) };
  const opened = mesh;
  const hidden: HiddenSessions = { read: () => new Set(), add: () => {} };
  const links: ThreadLinks = { read: () => [], add: () => {} };
  const updates: SessionNotification[] = [];
  const app = cotalAgent({ mesh: async () => opened, hidden, links, log: () => {}, version: "0.0.0-smoke" });
  const conn = client({ name: "smoke" }).onNotification(methods.client.session.update, ({ params }) => void updates.push(params)).connect(app);
  await conn.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
  await conn.agent.request(methods.agent.session.load, { sessionId: name, cwd: dir, mcpServers: [] });

  const lastOptions = (): SessionConfigOption[] =>
    (updates.filter((u) => u.update.sessionUpdate === "config_option_update").at(-1)?.update as { configOptions?: SessionConfigOption[] } | undefined)?.configOptions ?? [];
  type Shown = SessionConfigOption & { currentValue?: unknown; options?: { value: string }[]; description?: string };
  const byId = (list: readonly SessionConfigOption[], id: string) => list.find((o) => o.id === id) as Shown | undefined;

  const shown = await until(() => byId(lastOptions(), "seat.collaboration-mode") !== undefined);
  const mode = byId(lastOptions(), "seat.collaboration-mode");
  check("loading the thread shows the seat's collaboration mode, Default in force, with Default and Plan",
    shown && mode?.currentValue === "default" && JSON.stringify(mode.options?.map((o) => o.value)) === '["default","plan"]', { options: lastOptions(), host: shown ? undefined : hostLog.join("").slice(-2000) });
  const approvals = byId(lastOptions(), "seat.approval-policy"), sandbox = byId(lastOptions(), "seat.sandbox");
  check("its approvals and sandbox show locked, with one choice each and the seat's reason",
    approvals?.options?.length === 1 && sandbox?.options?.length === 1 && String(approvals.description).includes("Locked:") && String(sandbox.description).includes("Locked:"), [approvals, sandbox]);

  const writesBefore = settingsWrites().length;
  const planned = await conn.agent.request(methods.agent.session.setConfigOption, { sessionId: name, configId: "seat.collaboration-mode", value: "plan" });
  const after = byId(planned.configOptions ?? [], "seat.collaboration-mode");
  const sent = settingsWrites().slice(writesBefore) as { collaborationMode?: { mode?: string } }[];
  // Live, the reply is what Codex's own `thread/settings/updated` reported; the fixture journals the request too.
  check(`choosing Plan reaches Codex${live ? " (the installed codex)" : " as one thread/settings/update with the mode"}`, live ? after?.currentValue === "plan" : sent.length === 1 && sent[0]?.collaborationMode?.mode === "plan", live ? after : sent);
  check("the reply shows Plan for the next turn, with Default still in force", after?.currentValue === "plan" && String(after.description).includes("this turn runs default"), after);

  const lockedBefore = settingsWrites().length;
  const locked = await conn.agent.request(methods.agent.session.setConfigOption, { sessionId: name, configId: "seat.approval-policy", value: "untrusted" }).then(() => undefined, (e: { code?: number; message?: string }) => e);
  check("a locked option's change is refused as invalid params, and Codex is not asked", locked?.code === -32602 && settingsWrites().length === lockedBefore, locked);

  if (!live) {
  // A turn whose text holds TUI-PLAN switches the thread as an attached TUI would. First put the seat
  // back on Default, then let that turn run in Default and switch it to Plan from outside.
  await conn.agent.request(methods.agent.session.setConfigOption, { sessionId: name, configId: "seat.collaboration-mode", value: "default" });
  const seqBefore = seatRow()?.options?.seq ?? -1;
  const sentBefore = updates.length;
  await operator.unicast(presence.card.id, "TUI-PLAN now");
  const moved = await until(() => (seatRow()?.options?.seq ?? -1) > seqBefore);
  const refreshed = await until(() => updates.slice(sentBefore).some((u) => u.update.sessionUpdate === "config_option_update"
    && JSON.stringify((u.update as { configOptions?: SessionConfigOption[] }).configOptions?.find((o) => o.id === "seat.collaboration-mode")).includes('"currentValue":"plan"')));
  check("a mode changed at the seat's terminal moves its settings counter, and the thread is sent Plan", moved && refreshed, { seq: [seqBefore, seatRow()?.options?.seq], mode: byId(lastOptions(), "seat.collaboration-mode") });
  }
  conn.close();
} finally {
  mock.close();
  await mesh?.close().catch(() => {});
  await operator.stop().catch(() => {});
  if (host?.pid !== undefined) {
    try { process.kill(-host.pid, "SIGKILL"); } catch { /* the group is gone */ }
    host.stdout?.destroy();
    host.stderr?.destroy();
  }
  await killAndAwaitExit(broker, "SIGTERM");
  release();
  rmSync(dir, { recursive: true, force: true });
}
finish();
