/** Old manager operations fail usefully; uninstall requires an acknowledged, pinned shutdown. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CommandFailure } from "@cotal-ai/workspace";
import { killAndAwaitExit, skipSuite } from "@cotal-ai/smoke-kit";
import { managerViaDaemon } from "../daemon/client.js";
import { daemonPaths, daemonPathsFor } from "../daemon/endpoint.js";
import { holdLifetime } from "../daemon/lifetime.js";
import { createHostedManagers, daemonManagerIntentFile } from "../daemon/manager.js";

if (process.platform !== "linux") skipSuite("daemon-compat: Linux only");
const self = fileURLToPath(import.meta.url);
const repo = join(dirname(self), "..", "..");

// This is an owned process with a real kernel-held lifetime lock and socket credentials.
// It models manager-operation refusal and optional shutdown acknowledgement,
// not an old implementation or historical baseline proof.
if (process.argv[2] === "--old-endpoint") {
  const home = process.argv[3]!;
  const log = process.argv[4]!;
  const shutdownSupport = process.argv[5]!;
  const paths = home === "default" ? daemonPaths() : daemonPathsFor(home);
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  mkdirSync(paths.dir!, { recursive: true, mode: 0o700 });
  const lock = holdLifetime(paths.lock);
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let text = "";
    socket.on("data", (chunk) => {
      text += String(chunk);
      if (!text.includes("\n")) return;
      const request = JSON.parse(text.split("\n")[0]!) as { id: string; op: string };
      writeFileSync(log, `${request.op}\n`, { flag: "a", mode: 0o600 });
      const reply = request.op === "daemon-stop" && existsSync(shutdownSupport)
        ? { v: 1, id: request.id, ok: true, result: { version: "0.0.0" } }
        : { v: 1, id: request.id, ok: false, error: { code: "UNKNOWN_OP", message: "unknown operation" } };
      // Keep the acknowledged shutdown connection pinned until the native stop.
      if (reply.ok) socket.write(`${JSON.stringify(reply)}\n`);
      else socket.end(`${JSON.stringify(reply)}\n`);
    });
  });
  server.listen(paths.socket, () => { chmodSync(paths.socket, 0o600); process.stdout.write("ready\n"); });
  process.once("SIGTERM", () => {
    server.close(() => { lock.release(); process.exit(0); });
    for (const socket of sockets) socket.destroy();
  });
} else {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dc-")));
  const home = join(root, "selected home"), cotal = join(root, "cotal"), recorder = join(root, "native");
  const runtime = join(root, "runtime");
  for (const dir of [home, cotal, recorder, runtime]) mkdirSync(dir, { mode: 0o700 });
  const defaultHome = process.argv.includes("--default-home");
  const stateHome = defaultHome ? cotal : home;
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HOME: root, COTAL_HOME: cotal, XDG_CONFIG_HOME: join(root, "config"), XDG_RUNTIME_DIR: runtime, PATH: recorder, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY: "off", DO_NOT_TRACK: "1" };
  const paths = defaultHome ? daemonPaths(env, cotal) : daemonPathsFor(home, env);
  const wireLog = join(root, "wire.log"), nativeLog = join(root, "native.log");
  const shutdownSupport = join(root, "shutdown-supported");
  let child: ChildProcess | undefined;
  const control = httpServer(async (_request, response) => {
    try {
      assert.ok(existsSync(daemonManagerIntentFile("compat", stateHome)), "intent retained until native stop");
      await killAndAwaitExit(child!, "SIGTERM");
      response.end("stopped");
    } catch (error) { response.writeHead(500).end(String(error)); }
  });
  try {
    child = spawn(process.execPath, ["--import", "tsx", self, "--old-endpoint", defaultHome ? "default" : home, wireLog, shutdownSupport], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr!.on("data", (chunk) => { stderr += String(chunk); });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`old endpoint did not start: ${stderr}`)), 10_000);
      child!.stdout!.once("data", () => { clearTimeout(timer); resolve(); });
      child!.once("exit", (code) => { clearTimeout(timer); reject(new Error(`old endpoint exited ${code}: ${stderr}`)); });
    });
    // Optional external artifact, never a rewritten source or reverted implementation.
    const managerRequest: typeof managerViaDaemon = process.env.COTAL_COMPAT_BASELINE_CLIENT
      ? (await import(process.env.COTAL_COMPAT_BASELINE_CLIENT) as { managerViaDaemon: typeof managerViaDaemon }).managerViaDaemon
      : managerViaDaemon;
    for (const request of [{ op: "manager-start", space: "compat" }, { op: "manager-status", space: "compat" }, { op: "managers-stop" }] as const) {
      await assert.rejects(managerRequest({ paths }, request), (error: unknown) => {
        assert.ok(error instanceof CommandFailure, `expected typed CommandFailure, received ${String(error)}`);
        assert.equal(error.code, "LIFECYCLE_BLOCKED");
        assert.equal(error.native?.code, "UNKNOWN_OP");
        assert.match(error.remedy ?? "", /restart.*daemon user service.*service manager/);
        return true;
      });
      console.log(`  ✓ ${request.op} UNKNOWN_OP becomes typed refusal with restart remedy`);
    }
    const before = readFileSync(wireLog, "utf8");
    const foreign = join(stateHome, "daemon", "foreign");
    mkdirSync(foreign, { recursive: true, mode: 0o700 });
    writeFileSync(join(foreign, "manager-host.json"), "foreign-owned-marker");
    const intent = daemonManagerIntentFile("compat", stateHome);
    mkdirSync(dirname(intent), { recursive: true, mode: 0o700 });
    writeFileSync(intent, `${JSON.stringify({ v: 1, space: "compat" })}\n`, { mode: 0o600 });
    const unit = defaultHome ? "cotal-daemon.service" : `cotal-daemon-${createHash("sha256").update(home).digest("hex").slice(0, 16)}.service`;
    const unitPath = join(root, "config", "systemd", "user", unit), bytes = "[Service]\nExecStart=/owned/fixture\n";
    mkdirSync(dirname(unitPath), { recursive: true, mode: 0o700 });
    writeFileSync(unitPath, bytes, { mode: 0o600 });
    const receipt = join(paths.state, "service-unit.json");
    writeFileSync(receipt, JSON.stringify({ v: 1, unit, ...(defaultHome ? {} : { daemonHome: home }), unitPath, unitSha256: createHash("sha256").update(bytes).digest("hex"), installedAt: new Date().toISOString() }), { mode: 0o600 });
    await new Promise<void>((resolve) => control.listen(0, "127.0.0.1", resolve));
    const port = (control.address() as AddressInfo).port;
    writeFileSync(join(recorder, "systemctl"), `#!${process.execPath}\nconst fs=require('node:fs');(async()=>{const args=process.argv.slice(2).join(' ');if(args==='--user show-environment'){console.log(${JSON.stringify(`XDG_CONFIG_HOME=${join(root, "config")}`)});process.exit(0)}fs.appendFileSync(${JSON.stringify(nativeLog)},args+'\\n');if(args==='--user --no-ask-password --no-pager stop ${unit}'){const r=await fetch('http://127.0.0.1:${port}/stop');if(!r.ok)process.exit(99);}else if(!['--user --no-ask-password --no-pager disable ${unit}','--user --no-ask-password --no-pager daemon-reload'].includes(args))process.exit(99);})().catch(()=>process.exit(99));\n`, { mode: 0o700 });
    // PATH contains only the recorder. Neither real systemctl nor loginctl can be reached.
    const uninstall = () => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const cli = spawn(process.execPath, [join(repo, "bin/dist/cotal.js"), "daemon", "uninstall", ...(defaultHome ? [] : ["--daemon-home", home]), "--yes", "--json"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      cli.stdout.on("data", (chunk) => { output += String(chunk); });
      cli.stderr.on("data", (chunk) => { output += String(chunk); });
      const timer = setTimeout(() => { cli.kill("SIGKILL"); reject(new Error("uninstall timed out")); }, 15_000);
      cli.once("error", reject);
      cli.once("exit", (code) => { clearTimeout(timer); resolve({ code, output }); });
    });
    const refused = await uninstall();
    assert.equal(refused.code, 3, refused.output);
    const refusedError = JSON.parse(refused.output).error;
    assert.equal(refusedError?.code, "OPERATION_UNKNOWN");
    assert.match(refusedError?.message, /did not acknowledge shutdown/);
    for (const file of [intent, receipt, unitPath]) assert.ok(existsSync(file), `${file} retained`);
    assert.equal(existsSync(nativeLog), false, "unacknowledged shutdown cannot remove native supervision");
    assert.equal(child.exitCode, null, "unacknowledged endpoint remains alive");
    assert.equal(readFileSync(wireLog, "utf8"), `${before}daemon-stop\n`);
    console.log("  ✓ unsupported shutdown retains source, receipt and intent without native calls");
    // This endpoint still refuses manager operations, but now implements the shutdown
    // acknowledgement needed before the native service can be safely removed.
    writeFileSync(shutdownSupport, "supported", { mode: 0o600 });
    const nativeStop = `--user --no-ask-password --no-pager stop ${unit}\n--user --no-ask-password --no-pager disable ${unit}\n`;
    const record = join(dirname(intent), "service-connect.json");
    mkdirSync(record, { mode: 0o700 });
    const incomplete = await uninstall();
    assert.equal(incomplete.code, 3, incomplete.output);
    const incompleteError = JSON.parse(incomplete.output).error;
    assert.equal(incompleteError?.code, "OPERATION_UNKNOWN");
    assert.match(incompleteError?.message, /removing local service credentials and identity records failed/);
    for (const file of [record, intent, receipt, unitPath]) assert.ok(existsSync(file), `${file} retained`);
    assert.ok(child.exitCode !== null || child.signalCode !== null, "acknowledged shutdown reaped owned endpoint before record cleanup failed");
    assert.ok(readFileSync(nativeLog, "utf8") === nativeStop, "only the owned native service was stopped and disabled before record cleanup failed");
    console.log("  ✓ failed record cleanup retains source, receipt and intent after acknowledged shutdown");
    rmdirSync(record);
    const result = await uninstall();
    assert.equal(result.code, 0, result.output);
    assert.ok(readFileSync(nativeLog, "utf8") === `${nativeStop}${nativeStop}--user --no-ask-password --no-pager daemon-reload\n`, "the retry removed only the owned native service");
    assert.equal(readFileSync(wireLog, "utf8"), `${before}daemon-stop\ndaemon-stop\n`, "uninstall requests only pinned shutdown, never managers-stop");
    assert.ok(child.exitCode !== null || child.signalCode !== null, "native stop reaped owned endpoint");
    for (const file of [intent, receipt, unitPath]) assert.equal(existsSync(file), false, `${file} removed`);
    assert.equal(JSON.parse(result.output).result?.state, "removed", "uninstall reports Removed");
    assert.equal(readFileSync(join(foreign, "manager-host.json"), "utf8"), "foreign-owned-marker", "non-space directory retained");
    const managers = createHostedManagers(stateHome);
    await managers.resume();
    assert.equal(managers.status("compat").state, "stopped", "a later daemon starts with no hosting intent for the removed space");
    await managers.close();
    console.log(`  ✓ real ${defaultHome ? "default" : "explicit"}-home uninstall stops owned old endpoint natively, removes unit and forgets intent without managers-stop`);
    const status = defaultHome ? "`cotal daemon status`" : `\`cotal daemon status --daemon-home '${home}'\``;
    const scoped = (remedy: string | undefined) => remedy?.includes(status) === true;
    const safeRetry = (remedy: string | undefined) => remedy?.includes("the native service for that daemon") === true &&
      remedy.includes("retry the original uninstall command only if removal is still needed") && !remedy.includes("`cotal daemon uninstall");
    assert.deepEqual({
      shutdownScope: scoped(refusedError.remedy), recordScope: scoped(incompleteError.remedy),
      shutdownRetry: safeRetry(refusedError.remedy), recordRetry: safeRetry(incompleteError.remedy),
    }, { shutdownScope: true, recordScope: true, shutdownRetry: true, recordRetry: true }, "both uninstall refusals inspect the selected daemon before retrying the original command");
    console.log("  ✓ uninstall uncertainty advice preserves the selected daemon and original invocation");
    console.log("daemon-compat: passed (protocol fixture, not historical baseline proof)");
  } finally {
    if (child) await killAndAwaitExit(child, "SIGTERM");
    await new Promise<void>((resolve) => control.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}
