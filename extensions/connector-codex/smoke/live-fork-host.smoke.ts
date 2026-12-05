/**
 * A live Codex fork end to end through two real Codex hosts on a local broker, each driving the
 * installed `codex` against a local mock Responses endpoint. Seat A takes a turn; its control socket
 * answers the fork-source exchange the Manager makes; seat B launches from that snapshot through
 * `buildLaunch`, comes up on a new thread, and its next turn reaches the model with A's turn in its
 * history. Seat A's rollout is unchanged, and A keeps serving turns.
 *
 * Run: COTAL_CODEX_FORK_BIN=/abs/path/to/codex tsx extensions/connector-codex/smoke/live-fork-host.smoke.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { clientExchange, CotalEndpoint, isReachable, LOCAL_FORK_SNAPSHOT_MAX_BYTES, mintLifecycleUid, type ControlEndpoint, type LaunchOpts } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, skipSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { findRollout } from "../src/agui-rollout.js";
import { codexSeatHome } from "../src/session.js";
import { codexConnector } from "../src/extension.js";

const bin = process.env.COTAL_CODEX_FORK_BIN;
if (process.platform !== "linux") skipSuite("Codex live forks are offered on Linux only");
if (!bin) skipSuite("set COTAL_CODEX_FORK_BIN to an installed codex executable");
const { check, finish } = createSuite();

const requests: string[] = [];
const mock = createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    if (!req.url?.endsWith("/responses")) return void res.writeHead(404).end();
    requests.push(raw);
    const input = (JSON.parse(raw) as { input?: { role?: string; content?: { text?: string }[] }[] }).input ?? [];
    const last = input.filter((i) => i.role === "user").at(-1)?.content?.map((c) => c.text ?? "").join("") ?? "";
    res.writeHead(200, { "content-type": "text/event-stream" });
    const ev = (type: string, data: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev("response.created", { response: { id: "resp" } });
    ev("response.output_item.done", { item: { type: "message", role: "assistant", id: `msg_${requests.length}`, content: [{ type: "output_text", text: /ECHO:(\S+)/.exec(last)?.[1] ?? "OK" }] } });
    ev("response.completed", { response: { id: "resp", usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } });
    res.end();
  });
});
mock.listen(0, "127.0.0.1");
await once(mock, "listening");

const dir = realpathSync(mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN)));
const work = join(dir, "work");
mkdirSync(work);
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const space = "codexfork";
const sender = new CotalEndpoint({ space, servers, card: { name: "sender", id: "sender", kind: "agent" }, channels: [] });
sender.on("error", () => {});
const children: ChildProcess[] = [];
const artifacts: string[] = [];
let output = "";

async function waitFor<T>(what: string, probe: () => T | undefined | Promise<T | undefined>, ms = 60_000): Promise<T> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(100)) {
    const value = await probe();
    if (value !== undefined) return value;
  }
  throw new Error(`timeout waiting for ${what}\n${output.slice(-4000)}`);
}

function exchange(ep: ControlEndpoint, frame: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connectSocket(ep.path);
    const timer = setTimeout(() => socket.destroy(new Error(`control ${String(frame.op)} timed out`)), 15_000);
    socket.on("close", () => clearTimeout(timer));
    socket.on("error", reject);
    socket.on("connect", () => clientExchange(socket, ep, frame, (result) => {
      socket.destroy();
      if (!result.ok) reject(new Error(result.reason));
      else resolve(JSON.parse(result.reply) as Record<string, unknown>);
    }, { maxReplyBytes: Math.ceil(LOCAL_FORK_SNAPSHOT_MAX_BYTES / 3) * 4 + 2048 }));
  });
}

function launch(opts: LaunchOpts) {
  const spec = codexConnector.buildLaunch(opts);
  artifacts.push(...(spec.artifacts ?? []));
  const mockUrl = `http://127.0.0.1:${(mock.address() as { port: number }).port}/v1`;
  const env: NodeJS.ProcessEnv = {
    ...spec.env, COTAL_CODEX_BIN: bin, COTAL_CODEX_TUI: "0", COTAL_HOME: join(dir, "mesh-home"), HOME: work, COTAL_MODEL: "mock-model",
    COTAL_CODEX_CONFIG: JSON.stringify({ model_provider: '"mock"', "model_providers.mock": `{ name = "mock", base_url = "${mockUrl}", wire_api = "responses", supports_websockets = false }` }),
  };
  delete env.CODEX_HOME;
  delete env.OPENAI_API_KEY;
  const child = spawn(spec.command, spec.args, { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", (c) => { output += String(c); });
  child.stderr?.on("data", (c) => { output += String(c); });
  children.push(child);
  if (!spec.control) throw new Error("no control endpoint");
  const control = spec.control;
  return {
    child, control,
    session: () => waitFor(`${opts.name} readiness`, async () => {
      if (child.exitCode !== null) throw new Error(`${opts.name} exited ${child.exitCode}\n${output.slice(-4000)}`);
      const reply = await exchange(control, { op: "session" }).catch(() => undefined);
      return typeof reply?.sessionId === "string" ? reply.sessionId : undefined;
    }),
  };
}

const seen = (token: string) => requests.some((r) => r.includes(token));

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  await sender.start();
  const base = { space, workspaceRoot: dir, servers, events: false, cwd: work } satisfies Partial<LaunchOpts>;
  const a = launch({ ...base, name: "source", id: "source", lifecycleUid: mintLifecycleUid() });
  const sourceThread = await a.session();
  await sender.unicast("local.source", "ECHO:alpha-123");
  await waitFor("the source turn", () => seen("alpha-123") || undefined);
  const proof = await waitFor("an idle fork source", async () => {
    const reply = await exchange(a.control, { op: "fork-source", directory: work });
    return reply.ok === true ? reply : undefined;
  });
  check("the source seat answers a revision for its own thread", proof.sessionId === sourceThread && /^[a-f0-9]{64}$/.test(String(proof.revision)) && proof.snapshot === undefined, proof);
  check("another directory is refused", JSON.stringify(await exchange(a.control, { op: "fork-source", directory: dir })) === '{"ok":false}');
  const captured = await exchange(a.control, { op: "fork-source", directory: work, revision: proof.revision });
  const snapshot = Buffer.from(String(captured.snapshot ?? ""), "base64");
  check("the capture answers bytes with that revision", captured.ok === true && createHash("sha256").update(snapshot).digest("hex") === proof.revision);
  const sourceFile = findRollout(codexSeatHome(dir, space, "source"), sourceThread)!;
  const sourceBytes = readFileSync(sourceFile);

  const b = launch({
    ...base, name: "forked", id: "forked", lifecycleUid: mintLifecycleUid(),
    resume: sourceThread, resumeFromHandle: true, resumeSource: { cwd: work, store: "live:rt", revision: String(proof.revision), snapshot },
  });
  const forkThread = await b.session();
  check("the forked seat comes up on a new thread", forkThread !== sourceThread);
  const before = requests.length;
  await sender.unicast("local.forked", "ECHO:beta-456");
  await waitFor("the forked turn", () => seen("beta-456") || undefined);
  const forkedRequest = requests.slice(before).find((r) => r.includes("beta-456")) ?? "";
  check("the forked seat's turn reaches the model with the source's turn in its history", forkedRequest.includes("alpha-123"));
  await sender.unicast("local.source", "ECHO:gamma-789");
  await waitFor("the source's next turn", () => seen("gamma-789") || undefined);
  const sourceNext = requests.find((r) => r.includes("gamma-789")) ?? "";
  check("the source keeps serving and never sees the fork's turn", !sourceNext.includes("beta-456"));
  check("the source rollout was only appended to", readFileSync(sourceFile).subarray(0, sourceBytes.length).equals(sourceBytes));
  for (const seat of [a, b]) check("authenticated shutdown accepted", (await exchange(seat.control, { op: "shutdown" })).ok === true);
} catch (e) {
  check("live fork through two hosts", false, (e as Error).message);
} finally {
  for (const child of children) await killAndAwaitExit(child);
  await sender.stop().catch(() => undefined);
  mock.close();
  await killAndAwaitExit(broker);
  releaseBroker();
  for (const path of artifacts) rmSync(path, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
}
finish();
