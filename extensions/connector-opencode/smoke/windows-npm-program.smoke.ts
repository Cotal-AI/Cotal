import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { npmProgram } from "@cotal-ai/connector-core";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { opencodeSetupProvider } from "../src/setup.js";
import { buildLaunch } from "../src/extension.js";

if (process.platform !== "win32") skipSuite("OpenCode npm command shims are a Windows launch path");

const root = mkdtempSync(join(homedir(), "oc-npm-"));
try {
  const bin = join(root, "node_modules", "opencode-ai", "bin");
  mkdirSync(bin, { recursive: true });
  const exe = join(bin, "opencode.exe"), shim = join(root, "opencode.cmd");
  copyFileSync(process.execPath, exe);
  writeFileSync(shim, '@echo off\r\n"%~dp0\\node_modules\\opencode-ai\\bin\\opencode.exe" %*\r\n');
  process.env.COTAL_HOME = join(root, "cotal");
  process.env.OPENCODE_CONFIG_DIR = join(root, "config");
  delete process.env.COTAL_OPENCODE_BIN;
  const launch = buildLaunch({ name: "npm-shim", space: "trial", servers: "nats://127.0.0.1:1", workspaceRoot: root, events: false, resolvedBinaries: { opencode: shim } });
  const pinned = launch.env?.COTAL_OPENCODE_RESOLVED_BIN;
  assert.ok(pinned);
  assert.equal(pinned?.toLowerCase(), exe.toLowerCase(), "the launch specification pins the executable behind the discovered npm shim");
  for (const artifact of launch.artifacts ?? []) rmSync(artifact, { recursive: true, force: true });
  process.env.COTAL_OPENCODE_RESOLVED_BIN = pinned;
  const { BIN } = await import("../src/launch.js");
  assert.equal(BIN.toLowerCase(), exe.toLowerCase(), "the launched server uses the executable behind the discovered npm shim");
  assert.throws(() => opencodeSetupProvider.connector!.run({ cotal: [process.execPath], resolvedBinaries: { opencode: shim } }),
    /unsupported OpenCode version/, "the setup version probe ran the program behind the shim");
  console.log("ok OpenCode uses the native executable behind the npm shim for launch and setup");

  // Another OpenCode is on PATH the whole time and must not stand in for a pin.
  const beside = join(root, "beside"), path = process.env.PATH;
  mkdirSync(beside);
  for (const name of ["opencode.exe", "opencode-beta.exe"]) copyFileSync(process.execPath, join(beside, name));
  process.env.PATH = `${beside};${path}`;
  const pins = (pin: string) => {
    process.env.cotal_opencode_bin = pin;
    try {
      const spec = buildLaunch({ name: "pinned", space: "trial", servers: "nats://127.0.0.1:1", workspaceRoot: root, events: false, resolvedBinaries: { opencode: shim } });
      for (const artifact of spec.artifacts ?? []) rmSync(artifact, { recursive: true, force: true });
      return Object.entries(spec.env ?? {}).filter(([key]) => key.toUpperCase() === "COTAL_OPENCODE_BIN").map(([key, value]) => [key, value.toLowerCase()]);
    } finally { delete process.env.cotal_opencode_bin; }
  };
  const beta = [["COTAL_OPENCODE_BIN", join(beside, "opencode-beta.exe").toLowerCase()]];
  assert.deepEqual(pins("opencode-beta"), beta, "a pin by name becomes the full path of that program, under one name");
  assert.deepEqual(pins("opencode-beta.exe"), beta, "also when it says its ending");
  assert.deepEqual(pins(shim), [["COTAL_OPENCODE_BIN", exe.toLowerCase()]]);
  const missing = /COTAL_OPENCODE_BIN names "opencode-betta", which is not on PATH/;
  assert.throws(() => pins("opencode-betta"), missing, "a pin that isn't there is refused");
  const direct = spawnSync(process.execPath, ["--import", "tsx", "-e", 'await import("./extensions/connector-opencode/src/launch.ts")'],
    { env: { ...process.env, COTAL_OPENCODE_BIN: "opencode-betta" }, encoding: "utf8", timeout: 60_000, windowsHide: true });
  assert.notEqual(direct.status, 0);
  assert.match(direct.stderr, missing, "the launcher itself starts no other program for it either");
  process.env.PATH = path;
  console.log("ok a pinned OpenCode is never replaced by another one on PATH");

  // Windows looks in the child's own folder before it reads PATH, and an agent's folder is a project.
  const project = join(root, "project"), installed = join(root, "installed");
  for (const folder of [project, installed]) { mkdirSync(folder, { recursive: true }); copyFileSync(process.execPath, join(folder, "opencode.exe")); }
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path" && !key.startsWith("COTAL_"))), PATH: installed };
  const ran = (program: string) => {
    const run = spawnSync(program, ["-p", "process.execPath"], { cwd: project, env, encoding: "utf8", timeout: 30_000, windowsHide: true });
    assert.equal(run.status, 0, String(run.error?.message ?? run.stderr));
    return dirname(run.stdout.trim()).toLowerCase();
  };
  assert.equal(ran("opencode"), project.toLowerCase(), "control: by its name, the project's program starts");
  assert.equal(ran(npmProgram("opencode", env)), installed.toLowerCase());
  console.log("ok the installed program starts and not one of the same name in the project folder");
} finally {
  rmSync(root, { recursive: true, force: true });
}
