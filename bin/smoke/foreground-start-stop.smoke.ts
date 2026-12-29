/**
 * `cotal service start <name> --foreground` while its process is still coming up, with no broker and no Manager.
 *
 * The real binary runs from a sandboxed HOME, COTAL_HOME and project root against a registered space whose broker port
 * nothing listens on. The service is a small program that writes its PID and listens only when a file appears, so each
 * cell sends its signal at a fixed point: after the program started, before it is ready. Only the command gets the
 * signal, as from `kill` or a supervisor. A terminal's Ctrl-C reaches the program as well.
 *
 * Run: pnpm smoke:foreground-start-stop
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { createSuite, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";

if (process.platform === "win32") {
  console.log("GATED a foreground service start is refused on Windows");
  process.exit(0);
}

const { check, finish } = createSuite();
const WT = join(import.meta.dirname, "..", "..");
const TSX_LOADER = import.meta.resolve("tsx"), BIN = join(WT, "bin", "cotal.ts");
const home = realpathSync(mkdtempSync(join(tmpdir(), "cotal-foreground-stop-home-")));
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-foreground-stop-root-")));
const xdg = join(home, "xdg"), SPACE = "foreground_stop";
for (const dir of [join(root, ".cotal"), join(home, ".cotal"), xdg]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const anchor = recordSmokeSandbox({ root, cotalHome: join(home, ".cotal"), xdgConfigHome: xdg });
process.env.COTAL_HOME = join(home, ".cotal");
process.env.XDG_CONFIG_HOME = xdg;
const { recordMesh } = await import("@cotal-ai/workspace");
recordMesh({ space: SPACE, server: `nats://127.0.0.1:${await freePort()}`, root, mode: "open", ts: new Date().toISOString() });

const env: NodeJS.ProcessEnv = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith("COTAL_") || key === "INVOCATION_ID") delete env[key];
Object.assign(env, { HOME: home, USERPROFILE: home, COTAL_HOME: join(home, ".cotal"), XDG_CONFIG_HOME: xdg, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1", NO_COLOR: "1", COLUMNS: "200" });
env.PATH = (process.env.PATH ?? "").split(delimiter).filter((entry) => isAbsolute(entry)).join(delimiter);
const argv = (args: string[]) => ["--import", TSX_LOADER, BIN, ...args];
const cotal = (args: string[]) => spawnSync(process.execPath, argv(args), { cwd: root, env, encoding: "utf8", timeout: 120_000 });
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (done: () => boolean, ms: number) => { for (const end = Date.now() + ms; !done() && Date.now() < end;) await sleep(50); return done(); };

const program = join(root, "slow.mjs");
writeFileSync(program, `import { createServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
const [, , port, pid, ready] = process.argv;
writeFileSync(pid, String(process.pid));
const wait = setInterval(() => {
  if (!existsSync(ready)) return;
  clearInterval(wait);
  createServer((_, res) => res.end("ok")).listen(Number(port), "127.0.0.1");
}, 50);
`);

/** One foreground start and one signal to the command alone, before or after the program is ready. */
async function stopped(name: string, when: "before" | "after", signal: "SIGTERM" | "SIGINT") {
  const port = await freePort(), pidFile = join(root, `${name}.pid`), ready = join(root, `${name}.ready`), file = join(root, `${name}.json`);
  writeFileSync(file, JSON.stringify({
    schemaVersion: 1, space: SPACE,
    launch: { type: "process", executable: process.execPath, args: [program, String(port), pidFile, ready], cwd: root },
    readiness: { type: "http", url: `http://127.0.0.1:${port}/`, expectedStatus: 200, timeoutMs: 60_000 },
  }));
  const added = cotal(["service", "add", name, "--file", file, "--space", SPACE]);
  if (added.status !== 0) return { added: `${added.stdout}${added.stderr}` };
  const command = spawn(process.execPath, argv(["service", "start", name, "--space", SPACE, "--foreground", "--plain"]), { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "", exit: number | string | null | undefined, pid = 0;
  command.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  command.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  command.once("exit", (code, by) => { exit = code ?? by; });
  try {
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "" || exit !== undefined, 60_000);
    pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
    const seen = () => output.includes("Owned process running");
    if (when === "after") { writeFileSync(ready, ""); await until(() => seen() || exit !== undefined, 60_000); }
    // The command records its child before it asks for readiness, so its first questions are behind it here.
    else await sleep(1000);
    const reported = seen(), running = pid > 0 && alive(pid);
    command.kill(signal);
    await until(() => exit !== undefined, 20_000);
    const gone = await until(() => !alive(pid), 2_000);
    const status = JSON.parse(cotal(["service", "status", name, "--space", SPACE, "--json"]).stdout || "{}");
    return { reported, running, exit, gone, state: status.result?.recordedState, output };
  } finally {
    if (exit === undefined) command.kill("SIGKILL");
    if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
  }
}

try {
  const after = await stopped("ready-term", "after", "SIGTERM");
  check("control: a SIGTERM to the command after the service is ready ends the service too", after.reported === true && after.running === true && after.exit === 143 && after.gone === true && after.state === "stopped", after);
  for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
    const early = await stopped(`early-${signal.toLowerCase()}`, "before", signal);
    check(`a ${signal} to the command while the service is still coming up ends the service, and the command exits ${code}`, early.reported === false && early.running === true && early.exit === code && early.gone === true, early);
    check(`and the record of that start says stopped (${signal})`, early.state === "stopped", early.state);
  }
} finally {
  void anchor;
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  finish();
}
