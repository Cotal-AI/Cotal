/** Real CLI roster observations over an isolated broker, including chat joins, status and leave.
 * Run after building the binary: pnpm smoke:watch-roster:live. Requires nats-server on PATH.
 * The private scratch directory is retained with the raw observer output for diagnosis. */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { startEnabledPluginSpace } from "../../../packages/core/smoke/fixtures/enabled-plugin-space.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CotalEndpoint, isReachable, reportedCondition, setupSpaceStreams } from "@cotal-ai/core";
import { recordMesh } from "@cotal-ai/workspace";
import { awaitBrokerReady, createSuite, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { clean, cotalPty, repoRoot, type Pty } from "./_console-pty.js";
import { openTelemetryIntake } from "./_telemetry-intake.js";

const { check, finish } = createSuite();
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(read: () => boolean, ms = 8_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (read()) return true; await wait(100); }
  return read();
}
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const home = join(dir, "home"), root = join(dir, "project");
for (const path of [home, root]) mkdirSync(path, { mode: 0o700 });
const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined && !key.startsWith("COTAL_") && key !== "FORCE_COLOR") env[key] = value;
}
Object.assign(env, { HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1", TERM: "xterm-256color" });
process.env.COTAL_HOME = home;
const space = "watch-roster-live";
const port = await freePort();
const server = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-a", "127.0.0.1", "-js", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
// Keep the directory as evidence. Registration owns the broker, not the retained scratch tree.
const release = teardownOnSignal(broker);
const children: { child: ChildProcess; out: string; err: string; name: string }[] = [];
const endpoints: CotalEndpoint[] = [];
let terminal: Pty | undefined, terminalOut = "", terminalExit: number | undefined;
let intake: Awaited<ReturnType<typeof openTelemetryIntake>> | undefined;
function cli(name: string, args: string[], childEnv = env, target = { space, servers: server }) {
  const child = spawn(process.execPath, [join(repoRoot, "bin/dist/cotal.js"), ...args, "--space", target.space, "--server", target.servers], { cwd: root, env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
  const run = { child, out: "", err: "", name };
  child.stdout.on("data", (data: Buffer) => { run.out += data.toString(); });
  child.stderr.on("data", (data: Buffer) => { run.err += data.toString(); });
  children.push(run);
  return run;
}
function snapshots(run: { out: string }): { channels: { channel: string }[]; agents: { name: string; reportedStatus: string; condition: { code: string } | null }[]; endpoints: { name: string; reportedStatus: string }[] }[] {
  return run.out.split("\n").slice(0, -1).filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)).filter((record) => record.type === "snapshot").map((record) => record.data);
}
try {
  await awaitBrokerReady(() => isReachable(server), { servers: server, attempts: 50, delayMs: 200 });
  const fixture = await startEnabledPluginSpace();
  try {
    const file = join(home, "observer.creds");
    writeFileSync(file, await fixture.mintObserver(), { mode: 0o600 });
    try {
      const watch = cli("isolated", ["watch", "--view", "channels", "--creds", file, "--json"], env, fixture);
      try {
        check("a chat observer sees the ordinary channel on an isolated space", await until(() =>
          snapshots(watch).some(row => row.channels.some(c => c.channel === fixture.chatChannel)), 20_000), watch.err);
        check("the observer inventory omits a plugin name present in the registry but outside its grants",
          !watch.out.includes(fixture.hiddenChannel), snapshots(watch).at(-1)?.channels);
      } finally { await killAndAwaitExit(watch.child); }
      const inventory = cli("inventory", ["channel", "--creds", file, "--json"], env, fixture);
      const [code] = await once(inventory.child, "close", { signal: AbortSignal.timeout(20_000) });
      check("the channel registry inventory shows the ordinary entry without the isolated plugin name",
        code === 0 && inventory.out.includes(fixture.chatChannel) && !inventory.out.includes(fixture.hiddenChannel), inventory.out);
      const shown = cli("isolated-show", ["channel", "show", fixture.hiddenChannel, "--creds", file, "--json"], env, fixture);
      const [shownCode] = await once(shown.child, "close", { signal: AbortSignal.timeout(20_000) });
      check("channel show does not apply the stale per-thread replay override",
        shownCode === 0 && !Object.hasOwn(JSON.parse(shown.out).result.registry.channels, fixture.hiddenChannel), shown.out);
    } finally { unlinkSync(file); }
    const sender = await fixture.mintAgent({ post: ["new-chat"] });
    const senderFile = join(home, "sender.creds");
    writeFileSync(senderFile, sender.creds, { mode: 0o600 });
    try {
      const post = cli("new-chat", ["send", "-c", "new-chat", "hello", "--creds", senderFile, "--json"], env, fixture);
      const [code] = await once(post.child, "close", { signal: AbortSignal.timeout(20_000) });
      check("an unregistered chat warning lists ordinary names without the isolated plugin name",
        code === 0 && post.out.includes("CHANNEL_UNREGISTERED") && post.out.includes(fixture.chatChannel) &&
        !post.out.includes(fixture.hiddenChannel), post.out);
    } finally { unlinkSync(senderFile); }
  } finally { await fixture.close(); }

  await setupSpaceStreams({ servers: server, space });
  recordMesh({ space, server, root, mode: "open", ts: new Date().toISOString() });
  // POSIX signals let the real CLI close the observer. Only these clients report to loopback.
  if (process.platform !== "win32") intake = await openTelemetryIntake();
  const watchEnv = intake ? { ...env, COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url, DO_NOT_TRACK: "0" } : env;
  const plain = cli("plain", ["watch", "--view", "roster", "--plain"], watchEnv);
  const json = cli("json", ["watch", "--view", "roster", "--json"], watchEnv);
  // Ink's CI renderer waits until unmount to print. This PTY checks frames while the observer runs.
  terminal = cotalPty(["watch", "--view", "roster", "--space", space, "--server", server], {
    cwd: root, env: { ...env, CI: "false", CONTINUOUS_INTEGRATION: "false" }, cols: 180, rows: 40,
  });
  terminal.onData((data) => { terminalOut += data; });
  terminal.onExit(({ exitCode }) => { terminalExit = exitCode; });
  if (!await until(() => snapshots(json).length > 0 && plain.out.includes("snapshot") && clean(terminalOut).includes("q leave"), 20_000)) throw new Error("observers did not start");
  check("positive control: the JSON roster is initially empty", snapshots(json).at(-1)?.agents.length === 0 && snapshots(json).at(-1)?.endpoints.length === 0);
  check("an empty text roster says no participants", plain.out.includes("No participants in this observer snapshot."));

  const chat = cli("chat", ["chat", "--stdio", "--name", "ana", "general"]);
  check("positive control: the real chat CLI publishes endpoint presence", await until(() => snapshots(json).at(-1)?.endpoints.some((row) => row.name === "ana") === true, 20_000), chat.err);
  const who = cli("who", ["who", "--all", "--plain"]);
  check("positive control: who --all lists the chat session", await until(() => who.out.includes("ana")), who.err);
  check("plain roster updates when an endpoint joins", await until(() => /\bana\b.*\bendpoint\b.*\bidle\b/.test(plain.out)), plain.out);
  check("terminal roster includes the same endpoint", await until(() => /\bana\b.*\bendpoint\b.*\bidle\b/.test(clean(terminalOut))), clean(terminalOut));

  chat.child.stdin.write(`${JSON.stringify({ schemaVersion: 1, id: "status-1", type: "status", status: "working", activity: "roster-live-activity" })}\n`);
  check("positive control: JSON sees the chat status change", await until(() => snapshots(json).at(-1)?.endpoints.some((row) => row.name === "ana" && row.reportedStatus === "working") === true));
  check("plain roster updates endpoint state and qualifies unknown progress", await until(() => /\bana\b.*working - progress unknown.*roster-live-activity/.test(plain.out)), plain.out);
  check("terminal roster updates endpoint state and activity", await until(() => /\bana\b.*working - progress unknown.*roster-live-activity/.test(clean(terminalOut))), clean(terminalOut));

  const agent = new CotalEndpoint({ space, servers: server, consume: false, card: { name: "planner", kind: "agent", role: "reviewer" } });
  endpoints.push(agent);
  await agent.start();
  const service = new CotalEndpoint({ space, servers: server, consume: false, card: { name: "inventory", kind: "endpoint", role: "service" } });
  endpoints.push(service);
  await service.start();
  check("positive control: JSON carries mixed participants", await until(() => snapshots(json).at(-1)?.agents.some((row) => row.name === "planner") === true && snapshots(json).at(-1)?.endpoints.some((row) => row.name === "inventory") === true));
  check("plain roster retains agents alongside service and chat endpoints", await until(() => /planner.*agent.*reviewer/.test(plain.out) && /inventory.*endpoint.*service/.test(plain.out)), plain.out);

  const conditionOf = () => snapshots(json).at(-1)?.agents.find((row) => row.name === "planner")?.condition;
  check("JSON says that an agent without a condition has none", conditionOf() === null, snapshots(json).at(-1)?.agents);
  await agent.setCondition(reportedCondition("billing", { source: "unknown", status: 402 }));
  check("JSON carries why an agent is blocked", await until(() => conditionOf()?.code === "billing"), snapshots(json).at(-1)?.agents);
  check("plain roster names the same reason", await until(() => /planner.*idle \(billing/.test(plain.out)), plain.out);
  await agent.setCondition(null);
  check("JSON drops the reason when the agent goes on", await until(() => conditionOf() === null), snapshots(json).at(-1)?.agents);

  const left = plain.out.length, terminalLeft = terminalOut.length;
  chat.child.stdin.end();
  check("chat CLI closes normally", await until(() => chat.child.exitCode !== null) && chat.child.exitCode === 0, chat.err);
  check("positive control: JSON observes chat departure", await until(() => snapshots(json).at(-1)?.endpoints.every((row) => row.name !== "ana" || row.reportedStatus === "offline") === true));
  check("plain roster reports the endpoint departure", await until(() => /ana.*offline/.test(plain.out.slice(left)) || (plain.out.slice(left).includes("inventory") && !plain.out.slice(left).includes("ana"))), plain.out.slice(left));
  check("terminal roster reports the endpoint departure", await until(() => /ana.*offline/.test(clean(terminalOut.slice(terminalLeft))) || (clean(terminalOut.slice(terminalLeft)).includes("inventory") && !clean(terminalOut.slice(terminalLeft)).includes("ana"))), clean(terminalOut.slice(terminalLeft)));

  terminal.write("q");
  check("leaving the terminal observer exits normally", await until(() => terminalExit !== undefined) && terminalExit === 0);
  check("leaving the observer does not stop the agent", Boolean((await agent.multicast("observer left", { channel: "general" })).id));

  if (intake) {
    const events = intake.received;
    for (const [run, signal, code] of [[plain, "SIGINT", 130], [json, "SIGTERM", 143]] as const) {
      const closed = once(run.child, "close", { signal: AbortSignal.timeout(8_000) });
      run.child.kill(signal);
      const [status, killedBy] = await closed;
      check(`${run.name} watch keeps the shell status for ${signal}`, status === code && killedBy === null);
      await intake.waitForCommand(0, row => row.command === "watch" && row.exitCode === code);
      const event = events.find(row => row.event === "command" && row.command === "watch" && row.exitCode === code);
      check(`${run.name} watch records its handled signal without observer details`, event?.outcome === "error" && event.errorCode === null &&
        event.errorMessage === `watch ended after ${signal}` && event.errorStack === null && !JSON.stringify(event).includes(space));
    }
    check("the signalled observers close without sending a stop request", plain.err.includes("No agent stop request was sent") &&
      json.out.split("\n").some(line => line.includes('"type":"end"') && line.includes('"reason":"terminated"')) &&
      Boolean((await agent.multicast("observers closed", { channel: "general" })).id));
  }
} finally {
  intake?.server.close();
  if (terminal && terminalExit === undefined) {
    terminal.kill();
    if (!await until(() => terminalExit !== undefined)) throw new Error("owned terminal did not exit");
  }
  writeFileSync(join(dir, "terminal.log"), terminalOut);
  for (const run of children) {
    await killAndAwaitExit(run.child);
    if (run.child.exitCode === null && run.child.signalCode === null) throw new Error(`owned ${run.name} did not exit`);
    writeFileSync(join(dir, `${run.name}.stdout`), run.out);
    writeFileSync(join(dir, `${run.name}.stderr`), run.err);
  }
  for (const endpoint of endpoints.reverse()) await endpoint.stop();
  await killAndAwaitExit(broker);
  release();
  console.log(`Retained observer evidence: ${dir}`);
}
finish();
