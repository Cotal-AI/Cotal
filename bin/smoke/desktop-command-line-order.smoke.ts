/** Run one real install order on a clean native-cell runner, using the desktop build for this source. */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { skipSuite } from "@cotal-ai/smoke-kit";

const windows = process.platform === "win32";
if (!windows && process.platform !== "darwin") skipSuite("desktop command-line order needs macOS or Windows");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted", "this suite installs the desktop app on a disposable runner");
const order = process.env.COTAL_TEST_INSTALL_ORDER;
assert.ok(order === "app-first" || order === "terminal-first", "select one install order per runner");
const runnerTemp = process.env.RUNNER_TEMP!;
const packages = join(runnerTemp, "cotal-desktop-order-package");
const suffix = windows ? "x64-setup.exe" : ".dmg";
const files = readdirSync(packages, { recursive: true, encoding: "utf8" });
const assets = files.filter(file => file.endsWith(suffix));
assert.equal(assets.length, 1, `expected one desktop installer ending in ${suffix}: ${assets.join(", ")}`);
const asset = join(packages, assets[0]!);
const repo = fileURLToPath(new URL("../..", import.meta.url));
const work = mkdtempSync(join(runnerTemp, "cotal-order-"));
const home = windows ? userInfo().homedir : join(work, "home");
mkdirSync(home, { recursive: true });
const app = windows ? join(process.env.LOCALAPPDATA!, "Cotal") : "/Applications/Cotal.app";
assert.ok(!existsSync(app), `${app} already exists`);
const resources = windows ? app : join(app, "Contents", "Resources");
const runtime = join(resources, "runtime");
const entry = join(runtime, "dist", "cotal.js");
const bundledNode = windows ? join(app, "node.exe") : join(app, "Contents", "MacOS", "cotal-node");
const appCommand = join(resources, "bin", windows ? "cotal.cmd" : "cotal");
const prefix = windows ? join(work, "npm") : join(home, ".local", "share", "cotal");
const cliEntry = windows ? join(prefix, "node_modules", "cotal-ai", "dist", "cotal.js") : join(prefix, "lib", "node_modules", "cotal-ai", "dist", "cotal.js");
const launcher = windows ? join(prefix, "cotal.ps1") : order === "app-first" ? join(work, "installer bin", "cotal") : join(home, ".local", "bin", "cotal");
const shell = userInfo().shell ?? "/bin/zsh";
const cleanEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) if (key.startsWith("COTAL_")) delete cleanEnv[key];
const env: NodeJS.ProcessEnv = { ...cleanEnv, HOME: home, SHELL: shell, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1" };
const cwd = work;
const run = (file: string, args: string[], input?: string) => execFileSync(file, args, { env, cwd, input, timeout: 180_000, encoding: "utf8" }).trim();
const ps = (script: string) => run(join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
  "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(`$ErrorActionPreference='Stop'; ${script}`, "utf16le").toString("base64"),
]);
const psQuote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const freshPath = "$env:Path = (@([Environment]::GetEnvironmentVariable('Path', 'Machine'), [Environment]::GetEnvironmentVariable('Path', 'User')) | Where-Object { $_ }) -join ';'";
const minimalPath = "/usr/bin:/bin:/usr/sbin:/sbin";
let appVersion: string;

if (windows) {
  // npm expects its prefix to be on PATH before a global install; put it there in both orders.
  ps(`$old = [Environment]::GetEnvironmentVariable('Path', 'User'); [Environment]::SetEnvironmentVariable('Path', ${psQuote(`${prefix};${dirname(process.execPath)};`)} + $old, 'User')`);
}

async function installApp(): Promise<void> {
  if (windows) {
    run(asset, ["/S", "/NS"]);
  } else {
    const mount = join(work, "dmg");
    mkdirSync(mount);
    run("hdiutil", ["attach", asset, "-mountpoint", mount, "-nobrowse", "-readonly", "-quiet"]);
    try { run("/usr/bin/ditto", [join(mount, "Cotal.app"), app]); }
    finally { run("hdiutil", ["detach", mount, "-quiet"]); }
    // macOS adds its PATH entry on first launch, not when copying off the disk image.
    const log: string[] = [];
    const desktop = spawn(join(app, "Contents", "MacOS", "cotal-desktop"), [], { cwd, env });
    desktop.stdout.on("data", chunk => log.push(String(chunk)));
    desktop.stderr.on("data", chunk => log.push(String(chunk)));
    const receipt = join(home, "Library", "Application Support", "ai.cotal.desktop", "command-line.json");
    try {
      for (let i = 0; i < 60 && !existsSync(receipt) && desktop.exitCode === null; i++) await delay(1_000);
      assert.ok(existsSync(receipt), `the app did not set up its command-line PATH: ${log.join("")}`);
    } finally { desktop.kill(); } // Only the app process launched above; no service is installed.
  }
  assert.ok(existsSync(join(runtime, "desktop-runtime.json")), "installed app runtime marker");
  appVersion = run(bundledNode, [entry, "--version"]).split(/\r?\n/, 1)[0]!;
  assert.match(appVersion, /^cotal-ai \d+\./);
  // Replay the same stdin request as the app's sidecar bridge, with the current user PATH on Windows.
  const updatedPath = windows ? ps(`${freshPath}; [Console]::Write($env:Path)`) : undefined;
  const reply = execFileSync(bundledNode, [entry, "daemon", "desktop"], {
    cwd, env: updatedPath === undefined ? env : { ...Object.fromEntries(Object.entries(env).filter(([name]) => name.toLowerCase() !== "path")), Path: updatedPath },
    input: '{"op":"command-line"}\n', timeout: 120_000, encoding: "utf8",
  }).trim();
  console.log(`app command-line request: ${reply}`);
  assert.ok(reply.split(/\r?\n/).some(line => {
    const frame = JSON.parse(line);
    return frame.event === "result" && frame.ok === true;
  }), "the packaged runtime must accept the app's command-line request");
}

function installTerminal(): void {
  if (windows) {
    const tarballs = files.filter(file => /^cotal-ai-.*\.tgz$/.test(file));
    assert.equal(tarballs.length, 1, "expected the npm tarball packed from the source under test");
    // Invoke the documented npm command from PowerShell without changing the account's policy.
    try { ps(`& npm.cmd install --global --prefix ${psQuote(prefix)} --no-audit --no-fund ${psQuote(join(packages, tarballs[0]!))}; exit $LASTEXITCODE`); }
    catch (error) {
      if (order !== "app-first" || !String(error).includes("The cotal command already comes from the Cotal app.")) throw error;
      console.log("npm refused a second installation because the desktop runtime is installed");
    }
  } else {
    // Go through main(), including desktop detection, package staging, launcher and PATH setup.
    const result = run("/bin/sh", [join(repo, "install.sh"), "--no-setup"]);
    console.log(result);
  }
}

// Trace the first JS entry opened by the command. Version text alone cannot distinguish the two
// installations when the app and npm happen to ship the same version.
const trace = join(work, "entry.txt");
const preload = join(work, "entry.cjs");
writeFileSync(preload, `require('node:fs').appendFileSync(${JSON.stringify(trace)}, process.argv[1] + ${JSON.stringify("\n")});\n`);
function terminalCommand(): string {
  writeFileSync(trace, "");
  env.NODE_OPTIONS = `--require "${windows ? preload.replaceAll("\\", "/") : preload}"`;
  let output: string;
  try {
    if (windows) {
      output = ps(`${freshPath}; (Get-Command cotal).Source; & cotal --version; exit $LASTEXITCODE`);
    } else {
      // Start without the driver's PATH: the app and shell installer must supply theirs on login.
      const result = spawnSync(shell, ["-lic", "command -v cotal && cotal --version"], {
        cwd, env: { ...env, PATH: minimalPath }, encoding: "utf8", timeout: 120_000,
      });
      assert.equal(result.status, 0, `fresh shell: ${result.stdout}\n${result.stderr}\n${result.error ?? ""}`);
      output = result.stdout.trim();
    }
  } finally { delete env.NODE_OPTIONS; }
  console.log(`fresh terminal:\n${output}`);
  assert.match(output, /(?:^|\n)cotal-ai \d+\./);
  const launched = readFileSync(trace, "utf8").split(/\r?\n/)[0];
  assert.ok(launched, "recorded the entry executed by cotal");
  return realpathSync(launched);
}

function assertAppLauncher(): void {
  writeFileSync(trace, "");
  const result = spawnSync(launcher, ["--version"], {
    cwd, env: { ...env, PATH: minimalPath, NODE_OPTIONS: `--require "${preload}"` }, encoding: "utf8", timeout: 120_000,
  });
  assert.equal(result.status, 0, `${launcher}: ${result.stdout}\n${result.stderr}\n${result.error ?? ""}`);
  assert.equal(result.stdout.split(/\r?\n/, 1)[0], appVersion);
  const launched = readFileSync(trace, "utf8").split(/\r?\n/)[0];
  assert.ok(launched, `recorded the entry executed by ${launcher}`);
  assert.equal(realpathSync(launched), realpathSync(entry));
}

const editedLine = windows ? "\r\n# local edit\r\n" : "\n# local edit\n";

function checkAppFirstInstaller(): void {
  const version = appVersion.replace(/^cotal-ai /, "");
  const install = (selected: string, ...args: string[]) => spawnSync("/bin/sh", [join(repo, "install.sh"),
    "--yes", "--no-setup", "--no-modify-path", "--version", selected, ...args], {
    cwd, env: { ...env, COTAL_BIN_DIR: dirname(launcher) }, encoding: "utf8", timeout: 180_000,
  });
  const output = (result: ReturnType<typeof install>) => `${result.stdout}\n${result.stderr}\n${result.error ?? ""}`;
  const dryRun = install(version, "--dry-run");
  assert.equal(dryRun.status, 0, output(dryRun));
  assert.match(output(dryRun), /Would write a launcher/);
  assert.ok(!existsSync(dirname(launcher)) && !existsSync(prefix));
  console.log("app-first: dry run reports the launcher and writes neither launcher directory nor runtime");

  const other = version === "0.0.1" ? "0.0.2" : "0.0.1";
  const mismatch = install(other);
  assert.equal(mismatch.status, 1, output(mismatch));
  assert.ok(output(mismatch).includes(`provides Cotal ${version}, so this installer will not add Cotal ${other} beside it.`));
  assert.ok(!existsSync(dirname(launcher)) && !existsSync(prefix));
  console.log("app-first: a mismatched version is refused before writing the launcher or runtime");

  const first = install(version);
  assert.equal(first.status, 0, output(first));
  assertAppLauncher();
  console.log("app-first: the explicit launcher runs the app runtime at the requested version");
  const original = readFileSync(launcher);
  const again = install(version);
  assert.equal(again.status, 0, output(again));
  assert.deepEqual(readFileSync(launcher), original);
  console.log("app-first: the second install exits 0 and preserves the launcher bytes");

  for (const [label, bytes] of [["foreign file", Buffer.from("#!/bin/sh\nexit 42\n")],
    ["hand-edited forwarder", Buffer.concat([original, Buffer.from(editedLine)])]] as const) {
    writeFileSync(launcher, bytes);
    const refused = install(version);
    assert.equal(refused.status, 1, output(refused));
    assert.match(output(refused), /This computer has two Cotal installations/);
    assert.deepEqual(readFileSync(launcher), bytes);
    console.log(`app-first: ${label} is refused and preserved byte for byte`);
  }
  writeFileSync(launcher, original);
}

let edited: Buffer | undefined;
if (order === "app-first") {
  await installApp();
  assert.equal(terminalCommand(), realpathSync(entry), `app alone runs ${appCommand}`);
  if (windows) installTerminal();
  else checkAppFirstInstaller();
} else {
  installTerminal();
  assert.equal(terminalCommand(), realpathSync(cliEntry), "terminal-only install is runnable");
  appendFileSync(launcher, editedLine);
  edited = readFileSync(launcher);
  await installApp();
}

const actual = terminalCommand();
const failures: string[] = [];
if (actual !== realpathSync(entry)) failures.push(`fresh terminal ran the second runtime: ${actual}; expected ${entry}`);
if (order === "app-first" && existsSync(cliEntry)) failures.push(`terminal installer wrote a second runtime: ${cliEntry}`);
if (edited) {
  const dir = dirname(launcher);
  const preserved = [launcher, ...readdirSync(dir).filter(name => name.startsWith(".cotal-before-app.")).map(name => join(dir, name))]
    .some(file => existsSync(file) && readFileSync(file).equals(edited));
  if (!preserved) failures.push(`edited launcher was lost: ${relative(home, launcher)}`);
}
assert.deepEqual(failures, [], `${process.platform} ${order}: ${failures.join("; ")}`);
if (!windows) assertAppLauncher();
console.log(`${process.platform} ${order}: terminal and app use the bundled runtime`);

if (order === "terminal-first" && !windows) {
  // The shell installer, run again while the app is installed, finds the app's own launcher and changes nothing.
  const dir = dirname(launcher);
  const files = () => readdirSync(dir).filter(name => name === "cotal" || name.startsWith(".cotal-before-app.")).sort()
    .map(name => [name, readFileSync(join(dir, name), "utf8")]);
  const install = () => spawnSync("/bin/sh", [join(repo, "install.sh"), "--yes", "--no-setup", "--no-modify-path"], { cwd, env, encoding: "utf8", timeout: 180_000 });
  const before = files();
  assert.equal(before.length, 2, "the launcher and the one it replaced");
  const again = install();
  assert.equal(again.status, 0, `${again.stdout}\n${again.stderr}\n${again.error ?? ""}`);
  assert.deepEqual(files(), before);
  const own = readFileSync(launcher);
  for (const bytes of [Buffer.concat([own, Buffer.from(editedLine)]), Buffer.from("#!/bin/sh\nexit 42\n")]) {
    writeFileSync(launcher, bytes);
    const refused = install();
    assert.equal(refused.status, 1, `${refused.stdout}\n${refused.stderr}\n${refused.error ?? ""}`);
    assert.match(`${refused.stdout}\n${refused.stderr}`, /This computer has two Cotal installations/);
    assert.deepEqual(readFileSync(launcher), bytes);
  }
  writeFileSync(launcher, own);
  assertAppLauncher();
  console.log(`${process.platform} ${order}: running the installer again keeps the app's launcher, and refuses an edited or foreign one`);
}

if (order === "terminal-first") {
  if (windows) {
    ps(`$process = Start-Process -FilePath ${psQuote(join(app, "uninstall.exe"))} -ArgumentList '/S' -Wait -PassThru; exit $process.ExitCode`);
    assert.ok(!existsSync(bundledNode) && !existsSync(join(app, "uninstall.exe")), "the silent uninstall finished");
  } else {
    rmSync(app, { recursive: true });
  }
  assert.equal(terminalCommand(), realpathSync(cliEntry), "a fresh terminal runs the terminal installation again after removing the app");
  console.log(`${process.platform} ${order}: removing the app restored the terminal command`);
}
