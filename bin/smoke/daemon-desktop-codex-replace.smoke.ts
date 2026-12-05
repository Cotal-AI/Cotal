/** The actual OpenAI installer writes the current Windows user's PATH. Run on a disposable runner. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkSecretDir } from "@cotal-ai/core";

assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-codex-replace-")));
const daemonHome = join(root, "daemon");
const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:(?:COTAL|CODEX)_|OS$)/i.test(key)));
Object.assign(env, {
  HOME: join(root, "profile"), USERPROFILE: join(root, "profile"), COTAL_HOME: join(root, "cotal"),
  XDG_CONFIG_HOME: join(root, "xdg"), APPDATA: join(root, "appdata"), LOCALAPPDATA: join(root, "localappdata"),
  TEMP: join(root, "temp"), TMP: join(root, "temp"), CODEX_HOME: join(root, "codex"),
  COTAL_TELEMETRY: "off", DO_NOT_TRACK: "1",
});
const bin = join(env.LOCALAPPDATA!, "Programs", "OpenAI", "Codex", "bin");
const extra = join(bin, "unrelated.txt");
const npm = join(root, "npm");

interface Frame {
  event: string;
  line?: string;
  ok?: boolean;
  result?: { app?: { name: string; state: string; version?: string } };
  error?: { message?: string; native?: { code: string; detail?: { folder?: string; recovery?: string; output?: string } } };
}

const bridgeDiagnostics = `data:text/javascript,${encodeURIComponent(`
  const resources = () => JSON.stringify(process.getActiveResourcesInfo());
  process.once('beforeExit', () => console.error('[Codex smoke preload] beforeExit', resources()));
  setInterval(() => console.error('[Codex smoke preload] active resources', resources()), 15_000).unref();
`)}`;

async function request(label: string, replace?: true): Promise<Frame[]> {
  console.log(`[Codex smoke] ${label}: starting bridge`);
  // Service planning validates process.execArgv for the scheduled task. Keep the smoke preload out of it.
  const child = spawn(process.execPath, [cli, "daemon", "desktop", "--daemon-home", daemonHome], {
    env: { ...env, NODE_OPTIONS: `--import=${bridgeDiagnostics}`, COTAL_SMOKE_CODEX_CONSOLE: "1" }, windowsHide: true, timeout: 180_000,
  });
  const exited = once(child, "exit");
  const drained = once(child.stderr, "end");
  child.stdin.end(JSON.stringify({ op: "agent-app-install", name: "codex", ...(replace ? { replace } : {}) }) + "\n");
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics += chunk; process.stderr.write(chunk); });
  let output = "";
  for await (const chunk of child.stdout.setEncoding("utf8")) { output += chunk; process.stdout.write(chunk); }
  const [code, signal] = await exited;
  await drained;
  console.log(`[Codex smoke] ${label}: bridge exited (${signal ?? code})`);
  assert.equal(code, 0, `The Codex installer bridge did not exit successfully (${signal ?? code}):\n${output}`);
  if (label.startsWith("3:")) assert.match(diagnostics, /declined npm removal after verifying the replacement/);
  const frames = output.trim().split("\n").map(line => JSON.parse(line) as Frame);
  assert.equal(frames.at(-1)?.event, "result", `The Codex installer request did not return a result within three minutes:\n${output}`);
  assert.match(frames[0]?.line ?? "", /^Downloading the Codex installer from chatgpt\.com$/);
  const failure = frames.at(-1)?.error;
  assert.ok(!output.includes("download OpenAI’s Codex installer"), `Could not download OpenAI’s Codex installer from https://chatgpt.com/codex/install.ps1: ${failure?.message ?? ""}\n${output}`);
  return frames;
}

try {
  mkSecretDir(root);
  mkSecretDir(daemonHome);
  for (const dir of [env.HOME!, env.COTAL_HOME!, env.XDG_CONFIG_HOME!, env.APPDATA!, env.TEMP!, bin]) mkdirSync(dir, { recursive: true });
  // The installer identifies the older layout by its filenames; it does not run these files.
  writeFileSync(join(bin, "codex.exe"), "old Codex fixture");
  writeFileSync(join(bin, "rg.exe"), "old ripgrep fixture");
  const blocked = (await request("1: blocked")).at(-1)!;
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error?.native?.code, "CODEX_REPLACE_REQUIRED", JSON.stringify(blocked));
  assert.equal(blocked.error?.native?.detail?.folder, bin);
  assert.equal(readFileSync(join(bin, "codex.exe"), "utf8"), "old Codex fixture");

  writeFileSync(extra, "keep this file");
  const refused = (await request("2: unrelated file", true)).at(-1)!;
  assert.equal(refused.ok, false);
  assert.equal(refused.error?.native?.code, "CODEX_REPLACE_FAILED", JSON.stringify(refused));
  assert.equal(refused.error?.native?.detail?.recovery, "folder");
  assert.match(refused.error?.native?.detail?.output ?? "", /Refusing to replace non-empty directory/);
  assert.equal(readFileSync(extra, "utf8"), "keep this file");
  rmSync(extra);

  mkdirSync(npm);
  const shim = join(npm, "codex.cmd");
  writeFileSync(shim, "@echo This is the npm-managed fixture\r\n");
  const powershell = join(env.SystemRoot ?? env.SYSTEMROOT!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const pathCommand = "$ErrorActionPreference = 'Stop'; $p = [Environment]::GetEnvironmentVariable('Path', 'User'); [Environment]::SetEnvironmentVariable('Path', ($env:CODEX_SMOKE_NPM + ';' + $p), 'User')";
  execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", pathCommand], { env: { ...env, CODEX_SMOKE_NPM: npm }, windowsHide: true });
  const frames = await request("3: replacement", true);
  const done = frames.at(-1)!;
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.ok(frames.some(frame => frame.line === "Replacing the older Codex installation…"));
  assert.ok(frames.some(frame => frame.line === "Checking that Windows can find Codex…"));
  assert.equal(done.result?.app?.name, "codex");
  assert.match(done.result?.app?.version ?? "", /^\d+\.\d+\.\d+/);
  assert.match(readFileSync(shim, "utf8"), /npm-managed fixture/);
  assert.ok(lstatSync(bin).isSymbolicLink(), "OpenAI's installer replaced the original folder with its junction");
} finally {
  rmSync(root, { force: true, recursive: true });
}
