/**
 * A live Jcode fork end to end through two real Jcode seats on a local broker, each launched from
 * `jcodeConnector.buildLaunch` and talking to a local mock provider. Seat A runs its first turn and
 * refuses a fork source while that turn runs; when idle, its control socket answers the fork-source
 * exchange the Manager makes. Seat B launches from that snapshot into its own private home, and its
 * first turn reaches the model with A's turn in its history.
 *
 * Run: COTAL_JCODE_FORK_BIN=/abs/path/to/jcode tsx extensions/connector-jcode/smoke/live-fork-host.smoke.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { clientExchange, isReachable, LOCAL_FORK_SNAPSHOT_MAX_BYTES, mintLifecycleUid, type ControlEndpoint, type LaunchOpts } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, skipSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startMockProvider } from "../../../packages/workspace/smoke/live-conformance/mock-provider.js";
import { jcodeConnector } from "../src/extension.js";
import { jcodeForkRecordPath, jcodeSeatHome } from "../src/session-fork.js";

const bin = process.env.COTAL_JCODE_FORK_BIN;
if (process.platform !== "linux") skipSuite("Jcode live forks are offered on Linux only");
if (!bin) skipSuite("set COTAL_JCODE_FORK_BIN to an installed jcode executable");
const { check, finish } = createSuite();

const provider = await startMockProvider(["gpt-6.2-sol"]);
const dir = realpathSync(mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN)));
const work = join(dir, "work");
const home = join(dir, "home");
mkdirSync(work);
mkdirSync(join(home, ".jcode"), { recursive: true });
writeFileSync(join(home, ".jcode", "config.toml"), [
  "[provider]", 'default_provider = "mock"', 'default_model = "gpt-6.2-sol"', "",
  "[providers.mock]", 'type = "openai-compatible"', `base_url = "${provider.url}"`, 'auth = "none"', 'default_model = "gpt-6.2-sol"', "requires_api_key = false", "",
  "[[providers.mock.models]]", 'id = "gpt-6.2-sol"', "",
].join("\n"));
process.env.HOME = home;
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const space = "jcodefork";
const workspaceRoot = join(dir, "workspace");
mkdirSync(workspaceRoot);
const children: ChildProcess[] = [];
const artifacts: string[] = [];
let output = "";

async function waitFor<T>(what: string, probe: () => T | undefined | Promise<T | undefined>, ms = 400_000): Promise<T> {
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
  const spec = jcodeConnector.buildLaunch({ ...opts, resolvedBinaries: { jcode: bin! } });
  artifacts.push(...(spec.artifacts ?? []));
  const env: NodeJS.ProcessEnv = { ...spec.env, HOME: home, COTAL_HOME: join(dir, "mesh-home"), PATH: [dirname(process.execPath), dirname(bin!), process.env.PATH].join(delimiter) };
  const child = spawn(spec.command, spec.args, { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", (c) => { output += String(c); });
  child.stderr?.on("data", (c) => { output += String(c); });
  children.push(child);
  if (!spec.control) throw new Error("no control endpoint");
  return { child, control: spec.control };
}

const seen = (token: string) => provider.requests().some((r) => r.last.includes(token));
const forkSource = (control: ControlEndpoint) => exchange(control, { op: "fork-source", directory: work }).catch(() => ({ ok: false }));
const alive = (seat: { child: ChildProcess }, name: string) => {
  if (seat.child.exitCode !== null) throw new Error(`the ${name} seat exited ${seat.child.exitCode}\n${output.slice(-4000)}`);
};

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  const base = { space, workspaceRoot, servers, events: false, cwd: work, model: "gpt-6.2-sol" } satisfies Partial<LaunchOpts>;
  const a = launch({ ...base, name: "source", id: "source", lifecycleUid: mintLifecycleUid(), prompt: "SLOW:20 ECHO:alpha-123" });
  await waitFor("the source turn to reach the model", () => { alive(a, "source"); return seen("alpha-123") || undefined; });
  check("a seat running a turn refuses a fork source", (await forkSource(a.control)).ok === false);
  const proof = await waitFor("an idle fork source", async () => {
    alive(a, "source");
    const reply = await forkSource(a.control);
    return reply.ok === true ? reply as Record<string, unknown> : undefined;
  });
  check("the source seat answers its session's revision and no bytes",
    typeof proof.sessionId === "string" && /^[a-f0-9]{64}$/.test(String(proof.revision)) && proof.snapshot === undefined, proof);
  check("another directory is refused", JSON.stringify(await exchange(a.control, { op: "fork-source", directory: dir })) === '{"ok":false}');
  check("another revision is refused", JSON.stringify(await exchange(a.control, { op: "fork-source", directory: work, revision: "0".repeat(64) })) === '{"ok":false}');
  const captured = await exchange(a.control, { op: "fork-source", directory: work, revision: proof.revision });
  const snapshot = Buffer.from(String(captured.snapshot ?? ""), "base64");
  check("the capture answers bytes with that revision", captured.ok === true && createHash("sha256").update(snapshot).digest("hex") === proof.revision);
  const exported = JSON.parse(snapshot.toString("utf8")) as { id: string; working_dir: string; messages: unknown[] };
  check("the snapshot is the seat's session in this directory, with the source's turn",
    exported.id === proof.sessionId && exported.working_dir === work && JSON.stringify(exported.messages).includes("alpha-123"));

  const before = provider.requests().length;
  const b = launch({
    ...base, name: "forked", id: "forked", lifecycleUid: mintLifecycleUid(), prompt: "ECHO:beta-456",
    resume: String(proof.sessionId), resumeFromHandle: true, resumeSource: { cwd: work, store: "live:rt", revision: String(proof.revision), snapshot },
  });
  await waitFor("the forked turn", () => { alive(b, "forked"); return seen("beta-456") || undefined; });
  const forked = provider.requests().slice(before).find((r) => r.last.includes("beta-456"));
  check("the forked seat's first turn reaches the model with the source's turn in its history", !!forked && forked.text.includes("alpha-123"));
  const record = JSON.parse(readFileSync(jcodeForkRecordPath(jcodeSeatHome(workspaceRoot, space, "forked")), "utf8")) as Record<string, unknown>;
  check("the fork's record names an opaque reference, not the source session",
    /^jfr1_/.test(String(record.source)) && record.transcriptSha256 === proof.revision, record);
  check("the source seat still answers its own fork source", (await forkSource(a.control)).ok === true);
  for (const seat of [a, b]) check("authenticated shutdown accepted", (await exchange(seat.control, { op: "shutdown" })).ok === true);
} catch (e) {
  check("live fork through two Jcode seats", false, (e as Error).message);
} finally {
  for (const child of children) await killAndAwaitExit(child).catch(() => {});
  for (const artifact of artifacts) rmSync(artifact, { recursive: true, force: true });
  await provider.close();
  await killAndAwaitExit(broker).catch(() => {});
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
}
finish();
