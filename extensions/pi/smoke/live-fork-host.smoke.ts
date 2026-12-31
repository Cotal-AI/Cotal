/**
 * A live Pi fork end to end through two real Pi seats on a local broker, each launched from
 * `piConnector.buildLaunch` in its own terminal and talking to a local mock provider. Seat A takes a
 * turn and refuses a fork source while it runs one; when idle, its control socket answers the
 * fork-source exchange the Manager makes. Seat B launches from that snapshot, comes up on a new
 * session, and its next turn reaches the model with A's turn in its history. A's session file is only
 * appended to, and A keeps serving turns without seeing B's.
 *
 * Run: COTAL_PI_FORK_BIN=/abs/path/to/pi tsx extensions/pi/smoke/live-fork-host.smoke.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { clientExchange, CotalEndpoint, isReachable, LOCAL_FORK_SNAPSHOT_MAX_BYTES, mintLifecycleUid, type ControlEndpoint, type LaunchOpts } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, skipSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startMockProvider } from "../../../packages/workspace/smoke/live-conformance/mock-provider.js";
import { piConnector } from "../src/connector.js";

const bin = process.env.COTAL_PI_FORK_BIN;
if (process.platform !== "linux") skipSuite("Pi live forks are offered on Linux only");
if (!bin) skipSuite("set COTAL_PI_FORK_BIN to an installed pi executable");
const { check, finish } = createSuite();

const provider = await startMockProvider(["mock-model"]);
const dir = realpathSync(mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN)));
const work = join(dir, "work");
const home = join(dir, "home");
const agentDir = join(home, ".pi", "agent");
mkdirSync(work);
mkdirSync(agentDir, { recursive: true });
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: false } }));
writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { mock: { baseUrl: provider.url, api: "openai-completions", apiKey: "mock",
  compat: { supportsDeveloperRole: false }, models: [{ id: "mock-model", reasoning: false, input: ["text"] }] } } }));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const space = "pifork";
const sender = new CotalEndpoint({ space, servers, card: { name: "sender", id: "sender", kind: "agent" }, channels: [] });
sender.on("error", () => {});
const children: ChildProcess[] = [];
const artifacts: string[] = [];
let output = "";

async function waitFor<T>(what: string, probe: () => T | undefined | Promise<T | undefined>, ms = 90_000): Promise<T> {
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

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** Pi runs in a terminal; `script` gives it one, as the Manager's pty runtime does. */
function launch(opts: LaunchOpts) {
  const spec = piConnector.buildLaunch({ ...opts, resolvedBinaries: { pi: bin! } });
  artifacts.push(...(spec.artifacts ?? []));
  const env: NodeJS.ProcessEnv = { ...spec.env, HOME: home, PI_CODING_AGENT_DIR: agentDir, TERM: "xterm-256color",
    COTAL_HOME: join(dir, "mesh-home"), PATH: [dirname(process.execPath), dirname(bin!), process.env.PATH].join(delimiter) };
  const command = `stty cols 160 rows 50; exec ${[spec.command, ...spec.args].map(quote).join(" ")}`;
  const child = spawn("script", ["-qfec", command, "/dev/null"], { cwd: work, env, stdio: ["pipe", "pipe", "pipe"] });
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

const seen = (token: string) => provider.requests().some((r) => r.last.includes(token));
const forkSource = (control: ControlEndpoint) => exchange(control, { op: "fork-source", directory: work });

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  await sender.start();
  const base = { space, workspaceRoot: dir, servers, events: false, cwd: work, model: "mock/mock-model" } satisfies Partial<LaunchOpts>;
  const a = launch({ ...base, name: "source", id: "source", lifecycleUid: mintLifecycleUid() });
  const sourceSession = await a.session();
  await sender.unicast("local.source", "ECHO:alpha-123");
  await waitFor("the source turn", () => seen("alpha-123") || undefined);
  const proof = await waitFor("an idle fork source", async () => {
    const reply = await forkSource(a.control);
    return reply.ok === true ? reply : undefined;
  });
  const sourceFile = String(proof.sessionId);
  check("the source seat answers a revision for its own session file", sourceFile.endsWith(".jsonl") && sourceFile.includes(sourceSession) &&
    /^[a-f0-9]{64}$/.test(String(proof.revision)) && proof.snapshot === undefined, proof);
  check("another directory is refused", JSON.stringify(await exchange(a.control, { op: "fork-source", directory: dir })) === '{"ok":false}');
  const captured = await exchange(a.control, { op: "fork-source", directory: work, revision: proof.revision });
  const snapshot = Buffer.from(String(captured.snapshot ?? ""), "base64");
  check("the capture answers bytes with that revision", captured.ok === true && createHash("sha256").update(snapshot).digest("hex") === proof.revision);
  check("the snapshot holds the source's turn", snapshot.toString("utf8").includes("alpha-123"));
  const sourceBytes = readFileSync(sourceFile);

  await sender.unicast("local.source", "SLOW:30 ECHO:busy-000");
  await waitFor("the slow turn to reach the model", () => seen("busy-000") || undefined);
  check("a seat running a turn refuses a fork source", (await forkSource(a.control)).ok === false);
  await waitFor("the slow turn to end", async () => ((await forkSource(a.control)).ok === true) || undefined);

  const b = launch({
    ...base, name: "forked", id: "forked", lifecycleUid: mintLifecycleUid(),
    resume: sourceFile, resumeFromHandle: true, resumeSource: { cwd: work, store: "live:rt", revision: String(proof.revision), snapshot },
  });
  const forkSession = await b.session();
  check("the forked seat comes up on a new session", forkSession !== sourceSession);
  const before = provider.requests().length;
  await sender.unicast("local.forked", "ECHO:beta-456");
  await waitFor("the forked turn", () => seen("beta-456") || undefined);
  const forked = provider.requests().slice(before).find((r) => r.last.includes("beta-456"));
  check("the forked seat's turn reaches the model with the source's turn in its history",
    !!forked && forked.text.includes("alpha-123") && !forked.text.includes("busy-000"));
  await sender.unicast("local.source", "ECHO:gamma-789");
  await waitFor("the source's next turn", () => seen("gamma-789") || undefined);
  const sourceNext = provider.requests().find((r) => r.last.includes("gamma-789"));
  check("the source keeps serving and never sees the fork's turn", !!sourceNext && !sourceNext.text.includes("beta-456"));
  check("the source session file was only appended to", readFileSync(sourceFile).subarray(0, sourceBytes.length).equals(sourceBytes));
  for (const seat of [a, b]) check("authenticated shutdown accepted", (await exchange(seat.control, { op: "shutdown" })).ok === true);
} catch (e) {
  check("live fork through two Pi seats", false, (e as Error).message);
} finally {
  await sender.stop().catch(() => {});
  for (const child of children) await killAndAwaitExit(child).catch(() => {});
  for (const artifact of artifacts) rmSync(artifact, { recursive: true, force: true });
  await provider.close();
  await killAndAwaitExit(broker).catch(() => {});
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
}
finish();
