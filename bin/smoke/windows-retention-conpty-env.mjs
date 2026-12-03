import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

assert.equal(process.platform, "win32");
const require = createRequire(new URL("../../implementations/manager/package.json", import.meta.url));
const { spawn } = require("@lydell/node-pty");
const { launchEnv } = await import(pathToFileURL(require.resolve("@cotal-ai/connector-core")));
const fixture = { PATH: process.env.PATH, HOME: process.env.HOME, COPY_REPORT: join(process.env.TEMP, "conpty-env-report") };

async function observe(label, env) {
  const marker = "COTAL_CONPTY_NODE_STARTED";
  const child = spawn(process.execPath, ["-e", `console.log('${marker}')`], {
    name: "xterm-256color", cols: 80, rows: 24, cwd: process.env.HOME, useConptyDll: true, env,
  });
  let stdout = "";
  child.onData(data => { stdout += data; });
  const exit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${label}: timed out, output=${JSON.stringify(stdout)}`)); }, 15_000);
    child.onExit(data => { clearTimeout(timer); resolve(data); });
  });
  console.log(`${label}: ${JSON.stringify({ executable: process.execPath, ...exit, stdout })}`);
  return { ...exit, started: stdout.includes(marker) };
}

const original = await observe("fixture environment", fixture);
const production = await observe("production launchEnv", { ...launchEnv(), COPY_REPORT: fixture.COPY_REPORT });
assert.ok(original.exitCode !== 0 && !original.started && production.exitCode === 0 && production.started,
  "expected only the original fixture environment to fail before Node startup");
console.log("COTAL_SMOKE_SENTINEL cells=1 passed=1 failed=0");
