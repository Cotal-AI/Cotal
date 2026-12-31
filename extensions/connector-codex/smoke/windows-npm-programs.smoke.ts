/**
 * On Windows npm and pnpm install Claude Code and Codex as command files (`claude.cmd`, `codex.cmd`), which a
 * program can't start without a shell. The connectors run the executable behind them. The command files below
 * hold the lines npm and pnpm write.
 *
 * Run: pnpm smoke:windows-npm-programs
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { npmProgram } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { codexProgram } from "../src/codex-program.js";

const { check, finish } = createSuite();
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-windows-npm-")));
const start = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n";
const npmClaude = `${start}"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n`;
const pnpmClaude = "@SETLOCAL\r\n@\"%~dp0\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe\"   %*\r\n";
const pnpm11Claude = pnpmClaude.replace("global\\5", "..\\global\\v11\\a1b2");
const npmCodex = `${start}\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`;
const pnpmCodex = "@SETLOCAL\r\n@IF EXIST \"%~dp0\\node.exe\" (\r\n  \"%~dp0\\node.exe\"  \"%~dp0\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n) ELSE (\r\n  node  \"%~dp0\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n)\r\n";
const [windowsPackage, target] = process.arch === "arm64" ? ["codex-win32-arm64", "aarch64-pc-windows-msvc"] : ["codex-win32-x64", "x86_64-pc-windows-msvc"];

/** A PATH folder with these files: text, or a copy of Node for `null`. */
function folder(name: string, files: Record<string, string | null>): string {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    if (text === null) copyFileSync(process.execPath, join(path, file)); else writeFileSync(join(path, file), text);
  }
  return path;
}
const codexPackage = (modules: string) => ({
  [`${modules}/@openai/codex/bin/codex.js`]: "",
  [`${modules}/@openai/codex/node_modules/@openai/${windowsPackage}/package.json`]: "{}",
  [`${modules}/@openai/codex/node_modules/@openai/${windowsPackage}/vendor/${target}/bin/codex.exe`]: null,
});
const env = (...folders: string[]) => ({ Path: folders.join(";") });
const claude = (named: string, ...folders: string[]) => npmProgram(named, env(...folders), undefined, "win32");
const codex = (named: string, ...folders: string[]) => codexProgram(named, env(...folders), "win32");

try {
  const claudeExe = "node_modules/@anthropic-ai/claude-code/bin/claude.exe";
  const codexExe = `node_modules/@openai/codex/node_modules/@openai/${windowsPackage}/vendor/${target}/bin/codex.exe`;
  const npm = folder("npm", { "claude.cmd": npmClaude, [claudeExe]: null, "codex.cmd": npmCodex, "node.exe": null, ...codexPackage("node_modules") });
  const pnpm = folder("pnpm", { "claude.cmd": pnpmClaude, [`global/5/${claudeExe}`]: null, "codex.cmd": pnpmCodex, "node.exe": null, ...codexPackage("global/5/node_modules") });
  const native = folder("native", { "claude.exe": null, "codex.exe": null });
  const broken = folder("broken", { "claude.cmd": npmClaude, "codex.cmd": npmCodex, "node_modules/@openai/codex/bin/codex.js": "" });
  const other = folder("other", { "claude.cmd": "@node \"%~dp0\\claude.js\" %*\r\n" });
  const empty = folder("empty", {});
  // A command file that names the program only in a comment or an echo.
  const commented = folder("commented", { "claude.cmd": `@REM "%dp0%\\${claudeExe.replaceAll("/", "\\")}"\r\n:: "%dp0%\\${claudeExe.replaceAll("/", "\\")}"\r\n@echo "%dp0%\\${claudeExe.replaceAll("/", "\\")}"\r\n`, [claudeExe]: null });
  const later = folder("later", { "claude.cmd": `@REM "%dp0%\\${claudeExe.replaceAll("/", "\\")}"\r\n${npmClaude}`, [claudeExe]: null });

  check("Claude Code from npm runs the executable its command file names", claude("claude", empty, npm) === join(npm, claudeExe));
  check("Claude Code from pnpm does too", claude("claude", pnpm) === join(pnpm, "global/5", claudeExe));
  const pnpm11 = folder("pnpm11", { "bin/claude.cmd": pnpm11Claude, [`global/v11/a1b2/${claudeExe}`]: null });
  check("Claude Code from pnpm 11 does too, whose command files stand in a folder of their own", claude("claude", join(pnpm11, "bin")) === join(pnpm11, "global/v11/a1b2", claudeExe));
  check("Codex from npm runs the executable of its Windows package, not Node", codex("codex", empty, npm) === join(npm, codexExe));
  check("Codex from pnpm does too", codex("codex", pnpm) === join(pnpm, "global/5", codexExe));
  check("a command file named by its full path gives the same executables", claude(join(npm, "claude.cmd")) === join(npm, claudeExe) && codex(join(npm, "codex.cmd")) === join(npm, codexExe));
  check("an executable on PATH is started by its full path, never by name", claude("claude", empty, native) === join(native, "claude.exe") && codex("codex", empty, native) === join(native, "codex.exe"));
  check("the first file on PATH decides, in PATH's own order: a command file before an executable, and after one", claude("claude", npm, native) === join(npm, claudeExe) && claude("claude", native, npm) === join(native, "claude.exe") && codex("codex", npm, native) === join(npm, codexExe) && codex("codex", native, npm) === join(native, "codex.exe"));
  check("a command file that runs something else comes first too: nothing further down is started in its place", claude("claude", other, native) === join(other, "claude.cmd") && claude("claude", native, other) === join(native, "claude.exe"));
  check("an executable named by its full path is unchanged", claude(join(native, "claude.exe")) === join(native, "claude.exe") && codex(join(native, "codex.exe")) === join(native, "codex.exe"));
  check("a command file with nothing behind it is the answer, and a file further down is not started in its place", claude("claude", broken, npm) === join(broken, "claude.cmd") && codex("codex", broken, npm) === join(broken, "codex.cmd"));
  check("a path in a comment or an echo is not the program", claude("claude", commented) === join(commented, "claude.cmd") && claude(join(commented, "claude.cmd")) === join(commented, "claude.cmd"));
  check("a comment before the line that starts the program does not hide that line", claude("claude", later) === join(later, claudeExe));
  check("a name with its ending is that one file on PATH", claude("claude.exe", npm, native) === join(native, "claude.exe") && claude("claude.cmd", native, npm) === join(npm, claudeExe) && claude("claude.exe", npm) === "claude.exe");
  const here = process.cwd();
  process.chdir(root);
  try {
    const found = claude("claude", "empty", "native");
    check("a relative folder on PATH gives an absolute path, never one the child's own folder would complete", isAbsolute(found) && found === join(process.cwd(), "native", "claude.exe") && claude("claude", ".") === "claude", found);
  } finally { process.chdir(here); }
  check("a name with a drive is not looked for on PATH", ["C:claude", "C:claude.exe", "c:claude.cmd"].every(name => claude(name, native, npm) === name));
  check("nothing on PATH leaves the name as it is", claude("claude", empty) === "claude" && npmProgram("claude", {}, undefined, "win32") === "claude");
  check("other systems keep the name", npmProgram(join(npm, "claude.cmd"), env(npm), undefined, "linux") === join(npm, "claude.cmd") && codexProgram("codex", env(npm), "darwin") === "codex");
  const runs = [claude("claude", npm), codex("codex", npm)].map(program => spawnSync(program, ["--version"], { encoding: "utf8", timeout: 30_000 }));
  check("both executables start without a shell", runs.every(run => run.status === 0 && run.stdout.trim() === process.version), runs.map(run => run.error?.message ?? run.status));
} finally {
  rmSync(root, { recursive: true, force: true });
}
finish();
