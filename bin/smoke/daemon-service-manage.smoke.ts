/**
 * Settings reads the background service, then Restart and Remove, through
 * `cotal daemon desktop`. On Linux the checks drive the built CLI through the
 * recording systemd stand-in. That stand-in never calls the host service manager.
 * macOS and Windows were not run.
 *
 * Run: pnpm smoke:daemon-service-manage
 */
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite } from "@cotal-ai/smoke-kit";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { processBirth } from "../daemon/lifetime.js";

const { check, finish } = createSuite();

if (process.platform !== "linux") {
  console.log(`  \u25cb Linux restart/remove fixture not run on ${process.platform}`);
  finish();
} else {
  const root = mkdtempSync(join(tmpdir(), "daemon-service-manage-"));
  const runtime = mkdtempSync(join("/tmp", "cotal-rt-"));
  chmodSync(runtime, 0o700);
  let server: ReturnType<typeof createServer> | undefined;
  try {
    const daemon = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
    const fixture = readFileSync(new URL("fixtures/daemon-systemd-tool.mjs", import.meta.url), "utf8");
    const cotal = join(root, "cotal");
    const home = join(cotal, "daemon");
    const config = join(root, "config");
    const unitDir = join(config, "systemd", "user");
    const calls = join(root, "calls.jsonl");
    const contextFile = join(root, "context.json");
    for (const leaf of [join(root, "home"), cotal, config, join(root, "native"), home, unitDir]) {
      mkdtempReady(leaf);
    }
    const resolvedHome = realpathSync(home);
    const resolvedConfig = realpathSync(config);
    const unitName = `cotal-daemon-${createHash("sha256").update(resolvedHome).digest("hex").slice(0, 16)}.service`;
    const unitPath = join(resolvedConfig, "systemd", "user", unitName);
    const context = {
      home: realpathSync(join(root, "home")),
      config: resolvedConfig,
      calls,
      units: [unitName],
      unitFileState: "enabled",
      environmentOutput: `HOME=${realpathSync(join(root, "home"))}\nXDG_CONFIG_HOME=${resolvedConfig}`,
    };
    writeFileSync(contextFile, `${JSON.stringify(context)}\n`, { mode: 0o600 });
    for (const tool of ["systemctl", "loginctl"]) writeFileSync(join(root, "native", tool), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !["NODE_OPTIONS", "NODE_PATH"].includes(key)));
    Object.assign(env, {
      HOME: context.home, USER: "smoke", LOGNAME: "smoke", COTAL_HOME: cotal,
      XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, XDG_STATE_HOME: join(root, "state"),
      PATH: `${join(root, "native")}:/usr/bin:/bin`, DAEMON_UNIT_FIXTURE: contextFile, DO_NOT_TRACK: "1", NO_COLOR: "1",
    });
    mkdtempReady(join(root, "state"));
    const operations = (): string[] => existsSync(calls)
      ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { operation: string }).operation)
      : [];
    const run = (verb: string, extra: string[] = []) => {
      const result = spawnSync(process.execPath, [daemon, "daemon", verb, "--daemon-home", home, "--json", ...extra], {
        cwd: root, env, encoding: "utf8", timeout: 30_000,
      });
      let doc: { result?: { state?: string; unit?: string }; error?: { message?: string; code?: string } } | undefined;
      try { doc = result.stdout ? JSON.parse(result.stdout) as typeof doc : undefined; } catch { doc = undefined; }
      return { status: result.status, doc, stdout: result.stdout, stderr: result.stderr, error: result.error?.message };
    };
    const desktop = (body: Record<string, unknown>) => {
      const result = spawnSync(process.execPath, [daemon, "daemon", "desktop", "--daemon-home", home], {
        cwd: root, env, encoding: "utf8", timeout: 30_000, input: `${JSON.stringify(body)}\n`,
      });
      const frames = result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as {
        event?: string; ok?: boolean;
        result?: { state?: string; unit?: string; agents?: string[]; availability?: string; version?: string | null; kind?: string | null; own?: boolean };
        error?: { code?: string; message?: string };
      });
      return { status: result.status, frame: frames.at(-1), stdout: result.stdout, stderr: result.stderr };
    };
    const desktopLive = (body: Record<string, unknown>) => new Promise<ReturnType<typeof desktop>>((resolve) => {
      const child = spawn(process.execPath, [daemon, "daemon", "desktop", "--daemon-home", home], { cwd: root, env });
      let stdout = "", stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
      child.stdin.end(`${JSON.stringify(body)}\n`);
      const timer = setTimeout(() => child.kill(), 30_000);
      child.on("close", (status) => {
        clearTimeout(timer);
        const frames = stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as NonNullable<ReturnType<typeof desktop>["frame"]>);
        resolve({ status, frame: frames.at(-1), stdout, stderr });
      });
    });

    const installed = run("install");
    const unitBytes = existsSync(unitPath) ? readFileSync(unitPath, "utf8") : "";
    const receiptPath = join(home, "service-unit.json");
    const receipt = existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, "utf8")) as { mechanism?: string; unit?: string; unitPath?: string; unitSha256?: string; daemonHome?: string } : undefined;
    const execLines = [...unitBytes.matchAll(/^ExecStart=(.*)$/gm)];
    const argv = execLines.length === 1 ? systemdArgv(execLines[0]![1]!) : [];
    const daemonAt = argv.indexOf("daemon");
    const entry = daemonAt >= 2 ? argv[daemonAt - 1] : undefined;
    check("install records one unit this CLI can identify", installed.status === 0 && installed.doc?.result?.state === "installed"
      && execLines.length === 1 && execLines[0]![0] === `ExecStart=${argv.map((part) => unitValue(part, true)).join(" ")}`
      && argv.includes("--max-semi-space-size=1") && argv[daemonAt + 1] === "serve" && argv[daemonAt + 2] === "--daemon-home" && argv[daemonAt + 3] === resolvedHome
      && entry !== undefined && realpathSync(entry) === realpathSync(daemon) && realpathSync(argv[0]!) === realpathSync(process.execPath)
      && unitBytes.includes("Environment=COTAL_DAEMON_NATIVE_SERVICE=1")
      && receipt?.mechanism === "systemd-user" && receipt.unit === unitName && receipt.unitPath === unitPath && receipt.daemonHome === resolvedHome
      && receipt.unitSha256 === createHash("sha256").update(unitBytes).digest("hex"), { status: installed.status, error: installed.doc?.error ?? installed.stderr, stdout: installed.stdout });

    const portrait = desktop({ op: "service" });
    check("a stopped service names this command-line install and no agents", portrait.frame?.ok === true
      && portrait.frame.result?.availability === "stopped" && portrait.frame.result.version === "0.185.3"
      && portrait.frame.result.kind === "cli" && portrait.frame.result.own === true
      && JSON.stringify(portrait.frame.result.agents) === "[]", portrait.frame ?? portrait.stderr);

    const beforeRestart = operations().length;
    const restarted = desktop({ op: "restart" });
    const restartOps = operations().slice(beforeRestart);
    check("restart with no agents stops and starts again, and the unit stays", restarted.frame?.ok === true && restarted.frame.result?.state === "restarted"
      && restartOps.indexOf("disable") >= 0 && restartOps.indexOf("disable") < restartOps.indexOf("stop")
      && restartOps.indexOf("enable") > restartOps.indexOf("stop") && restartOps.indexOf("enable") < restartOps.lastIndexOf("start")
      && readFileSync(unitPath, "utf8") === unitBytes && existsSync(receiptPath), { frame: restarted.frame, restartOps, stderr: restarted.stderr });

    const livePaths = daemonPathsFor(resolvedHome, env);
    mkdtempReady(livePaths.parent!);
    mkdtempReady(livePaths.dir!);
    writeFileSync(livePaths.lock, `${JSON.stringify({ v: 1, pid: process.pid, start: processBirth(process.pid), startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
    server = createServer((socket: Socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        const end = buffer.indexOf("\n");
        if (end < 0) return;
        const request = JSON.parse(buffer.slice(0, end)) as { id?: string };
        buffer = buffer.slice(end + 1);
        const result = {
          state: "ready", protocol: 1, version: "0.185.3", pid: process.pid, startedAt: "t", uptimeMs: 1, managers: [],
          agents: [{ space: "s", state: "read", observedAt: "t", agents: [{ name: "ada", application: "app", cwd: "/", startedAt: "t", state: "running" }] }],
        };
        socket.write(`${JSON.stringify({ v: 1, id: request.id ?? null, ok: true, result })}\n`);
      });
    });
    await new Promise<void>((resolve) => server!.listen(livePaths.socket, resolve));
    chmodSync(livePaths.socket, 0o600);
    const running = await desktopLive({ op: "service" });
    check("a running agent is named before restart", running.frame?.ok === true && running.frame.result?.availability === "running"
      && running.frame.result.own === true && JSON.stringify(running.frame.result.agents) === JSON.stringify(["ada"]), running.frame ?? running.stderr);
    const asked = operations().length;
    const held = await desktopLive({ op: "restart" });
    check("restart without that agent list does not restart", held.frame?.ok === true && held.frame.result?.state === "needs-confirm"
      && JSON.stringify(held.frame.result.agents) === JSON.stringify(["ada"])
      && !operations().slice(asked).some((op) => op === "disable" || op === "stop" || op === "start"), held.frame ?? held.stderr);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    rmSync(livePaths.socket, { force: true });
    rmSync(livePaths.lock, { force: true });

    const kept = desktop({ op: "remove-service", confirm: true, agents: ["someone-else"] });
    check("a different agent list does not remove the service", kept.frame?.ok === true && kept.frame.result?.state === "needs-confirm"
      && existsSync(unitPath) && existsSync(receiptPath), kept.frame ?? kept.stderr);
    const removed = desktop({ op: "remove-service", confirm: true, agents: [] });
    const after = desktop({ op: "service" });
    check("remove with the shown empty list deletes the unit and the receipt", removed.frame?.ok === true && removed.frame.result?.state === "removed"
      && !existsSync(unitPath) && !existsSync(receiptPath)
      && after.frame?.ok === true && after.frame.result?.availability === "absent", { removed: removed.frame, after: after.frame, stderr: removed.stderr || after.stderr });
  } finally {
    server?.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(runtime, { recursive: true, force: true });
  }
  finish();
  if (process.exitCode) process.exit(process.exitCode);
}

function mkdtempReady(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

/** systemd unquotes one item, then undoes the installer's specifier and variable escapes. */
function systemdArgv(source: string): string[] {
  return [...source.matchAll(/"((?:\\.|[^"\\])*)"|([^\s"]+)/g)].map((match) => (match[1] ?? match[2]!).replace(/\\([\\"])/g, "$1").replaceAll("%%", "%").replaceAll("$$", "$"));
}

function unitValue(value: string, exec = false): string {
  const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  return `"${exec ? escaped.replaceAll("$", "$$") : escaped}"`;
}
