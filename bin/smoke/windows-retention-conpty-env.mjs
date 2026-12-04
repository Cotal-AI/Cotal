import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const connectorCore = new URL("../../implementations/manager/node_modules/@cotal-ai/connector-core/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("package.json", connectorCore), "utf8"));
const { launchEnv } = await import(new URL(manifest.exports["."].import, connectorCore));
assert.equal(typeof launchEnv, "function");
if (process.platform !== "win32") {
  console.log(`Loaded connector-core launchEnv on Node ${process.version}; ConPTY requires Windows`);
  process.exit(0);
}
const require = createRequire(new URL("../../implementations/manager/package.json", import.meta.url));
const { spawn } = require("@lydell/node-pty");
const fixture = { PATH: process.env.PATH, HOME: process.env.HOME, COPY_REPORT: join(process.env.TEMP, "conpty-env-report") };

const marker = "COTAL_CONPTY_NODE_STARTED";
const caseName = process.argv[2];
if (caseName) {
  const env = caseName === "fixture" ? fixture : { ...launchEnv(), COPY_REPORT: fixture.COPY_REPORT };
  const child = spawn(process.execPath, ["-e", `console.log('${marker}')`], {
    name: "xterm-256color", cols: 80, rows: 24, cwd: process.env.HOME, useConptyDll: true, env,
  });
  child.onData(data => process.send({ output: data }));
  child.onExit(({ exitCode, signal }) => process.send({ exitCode, signal }, () => process.exit(0)));
  process.on("message", () => child.kill());
  process.send({ pid: child.pid });
} else {
  const fixture = await observe("fixture");
  const production = await observe("production");
  assert.ok((fixture.timedOut || typeof fixture.exitCode === "number" && fixture.exitCode !== 0) && !fixture.started && !production.timedOut && production.exitCode === 0 && production.started,
    "expected only the original fixture environment to fail before Node startup");
  console.log("COTAL_SMOKE_SENTINEL cells=1 passed=1 failed=0");
}

async function observe(label) {
  console.log(`START ${label} ConPTY case (${process.execPath})`);
  const worker = fork(fileURLToPath(import.meta.url), [label], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  let stdout = "", pid, exitCode, signal, timedOut = false, killTimer;
  const deadline = setTimeout(() => {
    timedOut = true;
    console.log(`TIMEOUT ${label}: seat PID ${pid ?? "not reported"}, worker PID ${worker.pid}, output=${JSON.stringify(stdout)}`);
    if (worker.connected) worker.send("stop", () => {});
    // A worker blocked in native spawn may not be able to handle the targeted seat stop.
    killTimer = setTimeout(() => worker.kill(), 3_000);
  }, 90_000);
  worker.on("message", message => {
    if (message.pid) pid = message.pid;
    if (message.output) stdout += message.output;
    if (typeof message.exitCode === "number") ({ exitCode, signal } = message);
  });
  const workerExit = await new Promise(resolve => {
    worker.once("exit", resolve);
    worker.once("error", error => { console.error(`${label}: ${error.message}`); resolve(null); });
  });
  clearTimeout(deadline);
  clearTimeout(killTimer);
  console.log(`END ${label}: ${JSON.stringify({ pid, exitCode: exitCode ?? null, signal, workerExit, timedOut, stdout })}`);
  return { exitCode, timedOut, started: stdout.includes(marker) };
}
