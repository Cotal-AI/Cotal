/** Run npm's actual Windows shims before and after the app that adopted them is removed. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { adoptWindowsInstallerCommands } from "../daemon/desktop-command-line.js";

if (process.platform !== "win32") skipSuite("desktop command-line Windows smoke needs native npm shims, cmd.exe and Windows PowerShell");
const { check, finish } = createSuite();

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cotal shim smoke-")));
const cmd = join(process.env.SystemRoot!, "System32", "cmd.exe");
const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const git = spawnSync(join(process.env.SystemRoot!, "System32", "where.exe"), ["git.exe"], { encoding: "utf8" });
const gitSh = [...(git.stdout ?? "").trim().split(/\r?\n/).filter(Boolean).map(file => join(dirname(file), "..", "bin", "sh.exe")),
  ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].flatMap(dir => dir ? [join(dir, "Git", "bin", "sh.exe")] : [])].find(existsSync);
if (!gitSh) console.log("Git for Windows sh.exe was not found; the sh execution checks are skipped.");

const options = { encoding: "utf8", timeout: 120_000 } as const;
const psQuote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const ps = (script: string) => spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand",
  Buffer.from(`$ErrorActionPreference = 'Stop'; ${script}`, "utf16le").toString("base64")], options);
const shPath = (file: string) => file.replaceAll("\\", "/");
const args = ["two words", "literal&value", "--flag"];
const names = ["cotal.cmd", "cotal.ps1", "cotal"] as const;

function fixture(label: string, exit: number): string {
  return `#!/usr/bin/env node
const argv = process.argv.slice(2);
// Windows PowerShell can start piped text with a byte order mark.
const input = argv.includes('--read-input') ? require('node:fs').readFileSync(0, 'utf8').replace(/^\\uFEFF/, '').trimEnd() : '';
console.log(JSON.stringify({ label: ${JSON.stringify(label)}, argv, input }));
process.exitCode = ${exit};
`;
}

function oldForwarders(node: string, entry: string): readonly string[] {
  const command = `& ${psQuote(node)} ${psQuote(entry)} @args`;
  const shQuote = (file: string) => `'${shPath(file).replaceAll("'", "'\\''")}'`;
  return [
    `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${node}" "${entry}" %*\r\nexit /b %errorlevel%\r\n`,
    `if ($MyInvocation.ExpectingInput) { $input | ${command} } else { ${command} }\r\nexit $LASTEXITCODE\r\n`,
    `#!/bin/sh\nexec ${shQuote(node)} ${shQuote(entry)} "$@"\n`,
  ];
}

function checkShimRuns(prefix: string, label: string, exit: number): void {
  const check = (shell: string, result: ReturnType<typeof ps>, argv = args, input = "") => {
    assert.equal(result.status, exit, `${shell} (${label}): ${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout.trim()), { label, argv, input }, shell);
  };
  const cmdArgs = args.map(arg => `"${arg}"`).join(" ");
  check("cmd.exe", spawnSync(cmd, ["/d", "/c", `cotal.cmd ${cmdArgs}`], { ...options, cwd: prefix, windowsVerbatimArguments: true }));
  const invoke = `& ${psQuote(join(prefix, "cotal.ps1"))} ${args.map(psQuote).join(" ")}`;
  check("powershell.exe", ps(`${invoke}; exit $LASTEXITCODE`));
  check("powershell.exe with piped input", ps(`'input from PowerShell' | ${invoke} --read-input; exit $LASTEXITCODE`), [...args, "--read-input"], "input from PowerShell");
  if (gitSh) check("Git sh", spawnSync(gitSh, [shPath(join(prefix, "cotal")), ...args], options));
}

try {
  const pkg = join(root, "local cotal package");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.0.1", bin: { cotal: "./dist/cotal.js" } }));
  writeFileSync(join(pkg, "dist", "cotal.js"), fixture("npm", 7));
  for (const previous of ["fresh", "legacy"]) {
    const prefix = join(root, `${previous} npm prefix`);
    const installed = ps(`& npm.cmd install --global --prefix ${psQuote(prefix)} --install-links --no-audit --no-fund ${psQuote(pkg)}; exit $LASTEXITCODE`);
    assert.equal(installed.status, 0, `${installed.stdout}\n${installed.stderr}\n${installed.error ?? ""}`);
    checkShimRuns(prefix, "npm", 7);

    const app = join(root, `${previous} app's folder`);
    mkdirSync(app);
    const node = join(app, "node.exe"), entry = join(app, "cotal.cjs");
    copyFileSync(process.execPath, node);
    writeFileSync(entry, fixture("app", 3));
    const originals = names.map(name => readFileSync(join(prefix, name)));
    const adopt = () => adoptWindowsInstallerCommands([prefix], node, entry, undefined);
    if (previous === "legacy") {
      const old = oldForwarders(node, entry);
      names.forEach((name, index) => {
        const launcher = join(prefix, name);
        renameSync(launcher, join(prefix, `.cotal-before-app.4242.${String(index).padStart(12, "0")}`));
        writeFileSync(launcher, old[index]!);
      });
      // A second matching kept shim makes this launcher ambiguous; the other kinds still heal.
      const extra = join(prefix, ".cotal-before-app.4242.abcdef012345");
      writeFileSync(extra, originals[0]!);
      assert.equal(adopt().launchers.length, 2);
      assert.equal(readFileSync(join(prefix, names[0]), "utf8"), old[0]);
      rmSync(extra);
    }
    const { launchers } = adopt();
    assert.equal(launchers.length, previous === "legacy" ? 1 : 3);
    for (const result of launchers) {
      assert.ok(result.state === "moved");
      const index = names.findIndex(name => result.launcher === join(prefix, name));
      assert.ok(index >= 0);
      const kept = /^\.cotal-before-app\.\d+\.[0-9a-f]{12}(\.cmd|\.ps1)?$/.exec(basename(result.kept));
      assert.ok(kept, result.kept);
      assert.equal(kept[1] ?? "", extname(result.launcher));
      assert.deepEqual(readFileSync(result.kept), originals[index]);
    }
    assert.deepEqual(adopt().launchers, []);
    checkShimRuns(prefix, "app", 3);
    rmSync(app, { recursive: true });
    checkShimRuns(prefix, "npm", 7);
    check(`${previous} Windows forwarders run the app and fall back to npm after removal`, true);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
finish();
