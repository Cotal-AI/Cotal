/** Built Windows bridge and retained CLI, with disposable paths and a local maker fixture. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { mkSecretDir } from "@cotal-ai/core/secret-fs";
import type { AgentAppSessionRequest } from "../daemon/agent-app-session-request.js";
import type { AgentAppReply } from "../daemon/agent-app-request.js";

assert.equal(process.platform, "win32", "run this fixture on Windows");
const systemRoot = process.env.SystemRoot;
assert.ok(systemRoot, "the Windows system directory is required");
const root = mkdtempSync(join(realpathSync(tmpdir()), "cotal-agent-apps-"));
const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
const preload = new URL("fixtures/daemon-agent-apps-windows.preload.mjs", import.meta.url).href;
const privateOutput = "private_fixture_maker_output_493";
const operationWaitMs = 30_000;
const fixtureWatchdogMs = 100_000;
let checks = 0;
const check = (condition: unknown, message: string) => { assert.ok(condition, message); checks++; };

function childFixture(mode: "desktop" | "desktop-agent-app-session") {
  const start = Date.now();
  const dir = join(root, mode);
  mkdirSync(dir);
  const home = join(dir, "profile");
  const state = join(dir, "daemon-home");
  const local = join(home, "AppData", "Local");
  const roaming = join(home, "AppData", "Roaming");
  const native = join(dir, "native");
  const comspec = join(systemRoot!, "System32", "cmd.exe");
  for (const folder of [local, roaming, native]) mkdirSync(folder, { recursive: true });
  mkSecretDir(state);
  const appFolder = join(home, ".local", "bin");
  const loginMarker = join(dir, "signed-in");
  const expectedPath = join(dir, "account-path");
  writeFileSync(expectedPath, native);
  writeFileSync(join(dir, "claude.fixture.cmd.txt"), ["@echo off", "if \"%1\"==\"--version\" (echo 9.8.7 ^(Claude Code^) & exit /b 0)",
    "if \"%1 %2\"==\"auth status\" (if exist \"%COTAL_WINDOWS_AGENT_APP_SMOKE%\\signed-in\" (exit /b 0) else (exit /b 1))",
    `if "%1 %2"=="auth login" (echo ${privateOutput} & type nul > "%COTAL_WINDOWS_AGENT_APP_SMOKE%\\signed-in" & exit /b 0)`, "exit /b 2", ""].join("\r\n"));
  writeFileSync(join(dir, "install-claude.ps1"), ["$ErrorActionPreference = 'Stop'", "$target = [IO.Path]::Combine($env:USERPROFILE, '.local\\bin')",
    "if (($env:PATH -split ';') -notcontains $target) { exit 42 }", "[void][IO.Directory]::CreateDirectory($target)",
    "[IO.File]::Copy([IO.Path]::Combine($env:COTAL_WINDOWS_AGENT_APP_SMOKE, 'claude.fixture.cmd.txt'), [IO.Path]::Combine($target, 'claude.cmd'))",
    `[Console]::Out.WriteLine('${privateOutput}')`, `[Console]::Error.WriteLine('${privateOutput}')`,
    "[IO.File]::WriteAllText([IO.Path]::Combine($env:COTAL_WINDOWS_AGENT_APP_SMOKE, 'maker-finished'), [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds().ToString())", "exit 0"].join("\r\n"));
  const child = spawn(process.execPath, [`--import=${preload}`, cli, "daemon", mode, "--daemon-home", state], {
    cwd: dir, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: {
      SystemRoot: systemRoot, windir: systemRoot, ComSpec: comspec, PATHEXT: ".COM;.EXE;.BAT;.CMD", PATH: native,
      HOME: home, USERPROFILE: home, LOCALAPPDATA: local, APPDATA: roaming, COTAL_HOME: join(home, ".cotal"),
      COTAL_WINDOWS_AGENT_APP_SMOKE: dir, COTAL_ALLOW_CHECKOUT_SEED: "1", DO_NOT_TRACK: "1", TEMP: dir, TMP: dir,
    },
  });
  const closed = once(child, "close");
  const timer = setTimeout(() => child.kill(), fixtureWatchdogMs);
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const calls = () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
  const firstPathReadMs = () => {
    const recorded = readFileSync(join(dir, "lifetimes"), "utf8");
    const started = /^(\d+) read-path spawn$/m.exec(recorded);
    const ended = /^(\d+) read-path close=0$/m.exec(recorded);
    return started && ended ? Number(ended[1]) - Number(started[1]) : NaN;
  };
  function report(phase: string) {
    const lifetimes = join(dir, "lifetimes");
    const maker = join(dir, "maker-finished");
    const childEvents = existsSync(lifetimes) ? readFileSync(lifetimes, "utf8").trim().split("\n").map(line => {
      const [at, ...event] = line.split(" ");
      return `${Number(at) - start}ms ${event.join(" ")}`;
    }) : [];
    console.log(`${mode} ${phase} after ${Date.now() - start}ms: ${[...childEvents, `maker-finished=${existsSync(maker) ? `${Number(readFileSync(maker, "utf8")) - start}ms` : "no"}`].join("; ")}`);
  }
  return { child, closed, calls, firstPathReadMs, expectedPath, appFolder, loginMarker, report, stderr: () => stderr, finish: () => clearTimeout(timer) };
}

async function legacyInstall() {
  const fx = childFixture("desktop");
  const chunks: string[] = [];
  fx.child.stdout.setEncoding("utf8").on("data", chunk => { chunks.push(chunk); });
  fx.child.stdin.end('{"op":"agent-app-install","name":"claude"}\n');
  try {
    await fx.closed;
    const out = chunks.join("");
    const frame = JSON.parse(out.trim().split("\n").at(-1) ?? "null");
    check(frame?.ok === true, `Windows legacy bridge install: ${JSON.stringify(frame)}`);
    check(frame.result.app.state === "signed-out" && frame.result.app.version === "9.8.7", "the Windows bridge discovers the installed .cmd shim and its signed-out state");
    check(frame.result.pathAdded === "your user PATH", "the Windows bridge reports PATH repair rather than asking for a restart");
    check(!out.includes(privateOutput) && !fx.stderr().includes(privateOutput), "maker output is not forwarded");
    check(!existsSync(fx.loginMarker), "install never starts sign-in");
    check(readFileSync(fx.expectedPath, "utf8").split(";").at(-1) === fx.appFolder, "the installer folder was added to the fixture account PATH");
    check(fx.calls().filter(step => step === "install-claude" || step === "append-path").join(",") === "install-claude,append-path", "one Windows installer, then one PATH append");
    const readMs = fx.firstPathReadMs();
    check(readMs >= 0 && readMs < 2_000, `the Windows fixture PATH reader does not load cmdlet modules (${readMs}ms)`);
  } finally { fx.report("after close"); fx.finish(); }
}

async function retainedInstall() {
  const fx = childFixture("desktop-agent-app-session");
  const reader = createInterface({ input: fx.child.stdout });
  const lines = reader[Symbol.asyncIterator]();
  let next = 0;
  const request = async (body: AgentAppSessionRequest): Promise<AgentAppReply> => {
    const id = String(++next);
    fx.child.stdin.write(`${JSON.stringify({ v: 1, id, request: body })}\n`);
    const line = await lines.next();
    assert.ok(!line.done, "the Windows retained CLI must answer before closing");
    assert.ok(!line.value.includes(privateOutput), "maker output does not enter a retained frame");
    const frame = JSON.parse(line.value);
    assert.equal(frame.id, id);
    assert.equal(frame.ok, true, JSON.stringify(frame));
    return frame.result;
  };
  try {
    const listing = await request({ op: "list" });
    assert.equal(listing.kind, "list");
    const claude = listing.apps.find(app => app.name === "claude");
    check(claude?.state === "missing" && claude.actions.includes("install"), "Windows list offers the missing maker's declared installer");
    const started = await request({ op: "install", app: "claude" });
    assert.equal(started.kind, "operation");
    const operationId = started.operationId;
    check(started.state === "running", "the Windows retained operation starts asynchronously");
    const pollStarted = Date.now();
    const deadline = pollStarted + operationWaitMs;
    let result = started;
    async function poll() {
      await delay(300);
      const polled = await request({ op: "operation", operationId });
      assert.equal(polled.kind, "operation");
      return polled;
    }
    while (result.state === "running" && Date.now() < deadline) result = await poll();
    const observed = `operation=${result.state}, app=${result.app.state}, version=${result.app.version ?? "missing"}`;
    const stages = result.events.map(event => event.stage).join(",");
    const calls = fx.calls().filter(step => ["read-path", "install-claude", "append-path"].includes(step));
    const detail = `${observed}; stages=${stages}; fixture calls=${calls.join(",")}`;
    console.log(`retained poll after ${Date.now() - pollStarted}ms: ${detail}`);
    check(result.state === "succeeded", `Windows retained install expected succeeded: ${detail}`);
    check(result.app.state === "signed-out", `Windows retained install expected signed-out: ${detail}`);
    check(result.app.version === "9.8.7", `Windows retained install expected version 9.8.7: ${detail}`);
    check(stages === "started,checking,downloading,verifying,finished", `progress uses the host's stages: ${detail}`);
    check(calls.slice(0, calls.indexOf("install-claude")).join(",") === "read-path,read-path", `one initial list and one pre-mutation PATH read: ${detail}`);
    check(!existsSync(fx.loginMarker) && !fx.stderr().includes(privateOutput), "no sign-in and no vendor output on stderr");
  } finally {
    fx.report("before EOF");
    fx.child.stdin.end();
    await fx.closed;
    fx.report("after EOF");
    fx.finish();
    reader.close();
  }
}

try {
  await legacyInstall();
  if (!process.argv.includes("--legacy-only")) await retainedInstall();
  console.log(`Windows agent apps through the built CLI bridge: ${checks} checks passed`);
} finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
