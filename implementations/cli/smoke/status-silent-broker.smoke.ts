/** Silent listeners stay distinct from refused ports across the shipped CLI's space reports. */
import assert from "node:assert/strict";
import { assertSmokeSandboxDown, emitSentinel, killAndAwaitExit, recordSmokeSandbox, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { preflightTarget } from "@cotal-ai/workspace";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin = join(import.meta.dirname, "../../../bin/dist/cotal.js");
process.umask(0o077);
const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}silent-broker-`));
const hostEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
let passed = 0;
const failures: string[] = [];
function check(name: string, condition: boolean): void {
  console.log(`${condition ? "PASS" : "FAIL"}: ${name}`);
  if (condition) passed++;
  else failures.push(name);
}
async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}
async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function scenario(name: "silent" | "refused", port: number, connections: () => number): Promise<void> {
  const home = join(root, name);
  const project = join(home, "project");
  mkdirSync(join(home, ".cotal"), { recursive: true });
  mkdirSync(project);
  async function run(args: string[], interruptOn?: Server) {
    const before = connections();
    const started = Date.now();
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: home,
      env: { ...hostEnv, HOME: home, USERPROFILE: home, COTAL_HOME: join(home, "state"), XDG_CONFIG_HOME: join(home, "xdg"), XDG_DATA_HOME: join(home, "data"), COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY: "off", NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += String(chunk); });
    child.stderr.on("data", chunk => { stderr += String(chunk); });
    const interrupt = () => child.kill("SIGTERM");
    interruptOn?.once("connection", interrupt);
    const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    }).finally(() => { clearTimeout(timer); interruptOn?.off("connection", interrupt); });
    const result = { args, code, ms: Date.now() - started, probes: connections() - before, stdout, stderr };
    console.log(JSON.stringify({ scenario: name, ...result }));
    return result;
  }
  const added = await run(["space", "add", name, "--server", `nats://127.0.0.1:${port}`, "--root", project, "--mode", "open", "--force", "--yes"]);
  assert.equal(added.code, 0, added.stderr);
  assert.equal((await run(["use", name])).code, 0);
  const expected = name === "silent" ? "slow-link" : "unreachable";
  for (const format of [[], ["--plain"], ["--json"]]) {
    const result = await run(["status", ...format]);
    check(`${name} status ${format} exits 0`, result.code === 0);
    if (name === "silent") check(`status ${format} runs one preflight (two probe attempts)`, result.probes === 2);
    if (format.includes("--json")) {
      const json = JSON.parse(result.stdout).result;
      check(`${name} selected connection`, json.selected.connection === expected);
      check(`${name} status space row`, json.meshes.items.find((item: { space: string }) => item.space === name)?.check === expected);
    } else {
      check(`${name} status label`, result.stdout.includes(name === "silent" ? "not answering" : "unreachable"));
      check(`${name} status no old timeout label`, !result.stdout.includes("connection timed out"));
    }
  }
  for (const command of [["send", "-c", "general", "x"], ["who"]]) {
    const result = await run(command);
    check(`${name} ${command[0]} refuses with exit 2`, result.code === 2);
    check(`${name} ${command[0]} diagnosis`, (result.stdout + result.stderr).includes(name === "silent" ? "not answering" : "no broker answered"));
  }
  for (const command of [["space"], ["space", "show", name]]) {
    for (const format of [[], ["--plain"], ["--json"]]) {
      const result = await run([...command, ...format]);
      check(`${name} ${command.join(" ")} ${format} exits 0`, result.code === 0);
      if (format.includes("--json")) {
        const json = JSON.parse(result.stdout).result;
        check(`${name} ${command.join(" ")} check`, (json.items?.find((item: { space: string }) => item.space === name) ?? json).check === expected);
      } else check(`${name} ${command.join(" ")} label`, result.stdout.includes(name === "silent" ? "not answering" : "unreachable"));
    }
  }
  // A silent observation must never delete the manual registration.
  assert.equal((await run(["space", "show", name, "--json"])).code, 0);
  const chat = ["chat", "--stdio", "--space", name];
  const normal = await run(chat);
  check(`${name} chat reports the broker refusal without an interrupt`, normal.code === 2 && normal.stderr.includes("TARGET_UNAVAILABLE") && normal.stdout === "");
  if (name === "silent" && process.platform !== "win32") {
    const stopped = await run(chat, silent);
    check("SIGTERM during chat preflight keeps exit 143 when the probe fails", stopped.code === 143);
    check("interrupted chat reports no admission and emits no session records", stopped.stderr.includes("interrupted before admission; no session was opened") && stopped.stdout === "");
  }
  // Stop accepting after both preflight attempts. Only a second dial can see a refused port.
  if (name === "silent") closeAfter = connections() + 2;
  const components = await run(["status", "--components"]);
  const [inventory, health = ""] = components.stdout.split("Component Health");
  check(`${name} component report records the selected connection`, inventory.includes(name === "silent" ? "not answering" : "unreachable"));
  check(`${name} broker row uses the same observation`, /broker\s+not-serving/.test(health) && health.includes(name === "silent" ? "accepted the connection but is not answering" : "no broker answered"));
}

const sockets = new Set<Socket>();
let connections = 0, closeAfter = Infinity;
const silent = createServer(socket => {
  if (++connections === closeAfter) silent.close();
  sockets.add(socket);
  socket.on("error", () => {});
  socket.on("close", () => sockets.delete(socket));
  socket.resume();
});
try {
  const port = await listen(silent);
  await scenario("silent", port, () => connections);
} finally {
  for (const socket of sockets) socket.destroy();
  if (silent.listening) await close(silent);
}
const refused = createServer();
const port = await listen(refused);
await close(refused);
await scenario("refused", port, () => 0);
// A stopped locally owned space must not mistake a replacement listener for its broker.
{
  const home = join(root, "foreign");
  const project = join(home, "project");
  const env = { ...hostEnv, HOME: home, COTAL_HOME: join(home, "state"), XDG_CONFIG_HOME: join(home, "xdg"), COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY: "off", NO_COLOR: "1" };
  const sandbox = recordSmokeSandbox({ root: project, cotalHome: env.COTAL_HOME, xdgConfigHome: env.XDG_CONFIG_HOME });
  async function run(args: string[]) {
    const options = { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"] };
    assertSmokeSandboxDown(sandbox, args, options);
    const child = spawn(process.execPath, [bin, ...args], options);
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    const code = await new Promise<number | null>(resolve => child.once("close", resolve)).finally(() => clearTimeout(timer));
    console.log(JSON.stringify({ args, code, output }));
    return { code, output };
  }
  const reservation = createServer();
  const port = await listen(reservation);
  await close(reservation);
  assert.equal((await run(["up", "--server", `nats://127.0.0.1:${port}`])).code, 0);
  assert.equal((await run(["down", "--yes"])).code, 0);
  for (const kind of ["http", "silent"] as const) {
    const sockets = new Set<Socket>();
    const listener = createServer(socket => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => sockets.delete(socket));
      if (kind === "http") socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    });
    await new Promise<void>(resolve => listener.listen(port, "127.0.0.1", resolve));
    try {
      for (const command of [["status", "--plain"], ["ps", "--plain"]]) {
        const result = await run(command);
        check(`${kind} ${command[0]} names occupied port and usable remedy`, /non-NATS listener/.test(result.output) && /cotal up --server/.test(result.output) && !/overloaded/.test(result.output));
        if (command[0] === "ps") check(`${kind} ps is target unavailable`, result.code === 2 && /TARGET_UNAVAILABLE/.test(result.output));
      }
    } finally {
      for (const socket of sockets) socket.destroy();
      await close(listener);
    }
  }
  const config = join(root, "substitute.conf");
  writeFileSync(config, `host: 127.0.0.1\nport: ${port}\n`);
  const nats = spawn("nats-server", ["-c", config], { stdio: "ignore" });
  const release = teardownOnSignal(nats);
  try {
    await new Promise(resolve => setTimeout(resolve, 500));
    const status = await run(["status", "--plain"]);
    check("plain NATS substitute is not reported reachable", /does not enforce Cotal authentication/.test(status.output) && !/Connection:\s+reachable/.test(status.output));
    const ps = await run(["ps", "--plain"]);
    check("plain NATS ps refuses with a remedy rather than unknown outcome", ps.code === 2 && /TARGET_UNAVAILABLE/.test(ps.output) && /Next/.test(ps.output) && /authentication/.test(ps.output));
    const components = await run(["status", "--components"]);
    check("plain NATS substitute does not replace the absent local broker component", /broker\s+absent/.test(components.output) && /does not enforce Cotal authentication/.test(components.output));
    const open = await preflightTarget({ root: project, space: "foreign-open", server: `nats://127.0.0.1:${port}`, mode: "open", tlsRequired: false, source: "flag-server", personaRoot: join(project, ".cotal", "agents") });
    check("foreign open NATS without JetStream still refuses without pruning", !open.ok && open.kind === "jetstream-unsupported" && !open.prune);
  } finally {
    await killAndAwaitExit(nats);
    release();
  }
}
console.log(`Retained sandbox: ${root}`);
assert.deepEqual(failures, [], "silent broker regression failures");
emitSentinel({ passed, failed: failures.length });
