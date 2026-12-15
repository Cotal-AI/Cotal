/**
 * A live Hermes fork end to end through two real Hermes gateways on a local broker, each launched
 * from `hermesConnector.buildLaunch` and talking to a local mock provider. Seat A runs its first
 * operator turn and refuses a fork source while that turn runs; when idle, its control socket
 * answers the fork-source exchange the Manager makes. Seat B launches from that snapshot into its own
 * profile, and its first turn reaches the model with A's turn in its history.
 *
 * Run: COTAL_HERMES_FORK_UV=/abs/path/to/uv tsx extensions/connector-hermes/smoke/live-fork-host.smoke.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { clientExchange, isReachable, LOCAL_FORK_SNAPSHOT_MAX_BYTES, mintLifecycleUid, type ControlEndpoint, type LaunchOpts } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, skipSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startMockProvider } from "../../../packages/workspace/smoke/live-conformance/mock-provider.js";
import { hermesConnector } from "../src/extension.js";
import { HERMES_FORK_RECORD, hermesSeatHome } from "../src/seat-home.js";

const uv = process.env.COTAL_HERMES_FORK_UV;
if (process.platform !== "linux") skipSuite("Hermes live forks are offered on Linux only");
if (!uv) skipSuite("set COTAL_HERMES_FORK_UV to an installed uv executable");
const { check, finish } = createSuite();

const provider = await startMockProvider(["mock-model"]);
const dir = realpathSync(mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN)));
const work = join(dir, "work");
const tmp = join(dir, "tmp");
mkdirSync(work);
mkdirSync(tmp);
// Each seat's profile lives under the temp directory, which both this process and the seats read.
process.env.TMPDIR = tmp;
process.env.HERMES_INFERENCE_PROVIDER = "custom";
process.env.CUSTOM_BASE_URL = provider.url;
process.env.CUSTOM_API_KEY = "mock";
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const space = "hermesfork";
const children: ChildProcess[] = [];
const artifacts: string[] = [];
let output = "";

async function waitFor<T>(what: string, probe: () => T | undefined | Promise<T | undefined>, ms = 240_000): Promise<T> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(250)) {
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
  const spec = hermesConnector.buildLaunch({ ...opts, resolvedBinaries: { uv: uv! }, envAllow: ["HERMES_INFERENCE_PROVIDER", "CUSTOM_BASE_URL", "CUSTOM_API_KEY", "TMPDIR"] });
  artifacts.push(...(spec.artifacts ?? []));
  const env: NodeJS.ProcessEnv = { ...spec.env, COTAL_HOME: join(dir, "mesh-home"), PATH: [dirname(process.execPath), dirname(uv!), process.env.PATH].join(delimiter) };
  const child = spawn(spec.command, spec.args, { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", (c) => { output += String(c); });
  child.stderr?.on("data", (c) => { output += String(c); });
  children.push(child);
  if (!spec.control) throw new Error("no control endpoint");
  return { child, control: spec.control };
}

const seen = (token: string) => provider.requests().some((r) => r.last.includes(token));
const forkSource = (control: ControlEndpoint) => exchange(control, { op: "fork-source", directory: work }).catch(() => ({ ok: false }));

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  const base = { space, workspaceRoot: dir, servers, events: false, cwd: work, model: "mock-model" } satisfies Partial<LaunchOpts>;
  const a = launch({ ...base, name: "source", id: "source", lifecycleUid: mintLifecycleUid(), prompt: "SLOW:20 ECHO:alpha-123" });
  await waitFor("the source turn to reach the model", () => {
    if (a.child.exitCode !== null) throw new Error(`the source seat exited ${a.child.exitCode}\n${output.slice(-4000)}`);
    return seen("alpha-123") || undefined;
  });
  check("a seat running a turn refuses a fork source", (await forkSource(a.control)).ok === false);
  const proof = await waitFor("an idle fork source", async () => {
    if (a.child.exitCode !== null) throw new Error(`the source seat exited ${a.child.exitCode}\n${output.slice(-4000)}`);
    const reply = await forkSource(a.control);
    return reply.ok === true ? reply as Record<string, unknown> : undefined;
  });
  check("the source seat answers its operator session's revision and no bytes",
    typeof proof.sessionId === "string" && /^[a-f0-9]{64}$/.test(String(proof.revision)) && proof.snapshot === undefined, proof);
  check("another directory is refused", JSON.stringify(await exchange(a.control, { op: "fork-source", directory: dir })) === '{"ok":false}');
  check("another revision is refused", JSON.stringify(await exchange(a.control, { op: "fork-source", directory: work, revision: "0".repeat(64) })) === '{"ok":false}');
  const captured = await exchange(a.control, { op: "fork-source", directory: work, revision: proof.revision });
  const snapshot = Buffer.from(String(captured.snapshot ?? ""), "base64");
  check("the capture answers bytes with that revision", captured.ok === true && createHash("sha256").update(snapshot).digest("hex") === proof.revision);
  const exported = JSON.parse(snapshot.toString("utf8")) as { cwd: string; session: string; messages: { content?: unknown }[] };
  check("the snapshot is the operator session in this directory, with the source's turn",
    exported.cwd === work && exported.session === proof.sessionId && exported.messages.some((m) => String(m.content).includes("alpha-123")));

  const before = provider.requests().length;
  const b = launch({
    ...base, name: "forked", id: "forked", lifecycleUid: mintLifecycleUid(), prompt: "ECHO:beta-456",
    resume: String(proof.sessionId), resumeFromHandle: true, resumeSource: { cwd: work, store: "live:rt", revision: String(proof.revision), snapshot },
  });
  await waitFor("the forked turn", () => {
    if (b.child.exitCode !== null) throw new Error(`the forked seat exited ${b.child.exitCode}\n${output.slice(-4000)}`);
    return seen("beta-456") || undefined;
  });
  const forked = provider.requests().slice(before).find((r) => r.last.includes("beta-456"));
  check("the forked seat's first turn reaches the model with the source's turn in its history", !!forked && forked.text.includes("alpha-123"));
  const record = JSON.parse(readFileSync(join(hermesSeatHome(space, "forked").home, HERMES_FORK_RECORD), "utf8")) as Record<string, unknown>;
  check("the fork's record names an opaque reference and a retained copy, not the source session",
    /^hfr1_/.test(String(record.source)) && record.source !== proof.sessionId && typeof record.retained === "object", record);
  check("the source seat still answers its own fork source", (await forkSource(a.control)).ok === true);
  for (const seat of [a, b]) check("authenticated shutdown accepted", (await exchange(seat.control, { op: "shutdown" })).ok === true);
} catch (e) {
  check("live fork through two Hermes seats", false, (e as Error).message);
} finally {
  for (const child of children) await killAndAwaitExit(child).catch(() => {});
  for (const artifact of artifacts) rmSync(artifact, { recursive: true, force: true });
  await provider.close();
  await killAndAwaitExit(broker).catch(() => {});
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
}
finish();
