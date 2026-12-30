/** Windows sharing violations and junctions in the declared path remover, without a maker install. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { agentAppReceiptFile, maintainAgentApp, maintenanceOffers, recordAgentAppInstall } from "../daemon/agent-app-maintenance.js";
import { daemonPaths } from "../daemon/endpoint.js";

if (process.platform !== "win32") skipSuite("declared agent app removal: Windows sharing and junction checks require Windows");
const root = mkdtempSync(join(tmpdir(), "cotal-remove-windows-"));
const previous = { USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA, CODEX_HOME: process.env.CODEX_HOME, CODEX_INSTALL_DIR: process.env.CODEX_INSTALL_DIR };
const paths = daemonPaths(process.env, join(root, "cotal"));
const first = join(root, "first.exe"), second = join(root, "second.exe"), link = join(root, "bin"), external = join(root, "external");
const receipt = agentAppReceiptFile(paths, "fixture");
const app = { name: "fixture", requires: ["fixture"], install: { title: "Fixture", maker: "Fixture", installers: {}, remove: {
  win32: { kind: "paths", paths: ["%USERPROFILE%\\first.exe", "%USERPROFILE%\\second.exe", "%USERPROFILE%\\bin"] } as const,
} } };
const host = { paths, path: "", program: first, fresh: async () => existsSync(first) ? { state: "installed", version: "1.0.0" } : { state: "missing" },
  runningAgents: async () => 0, run: async () => assert.fail("no maker command"), rerunInstaller: async () => assert.fail("no installer") };

const stillOpen = { outcome: "failed", message: "Fixture is still open. Close it, then try again. Nothing was removed." };

async function whileOpen(file: string, work: () => Promise<void>): Promise<void> {
  const command = "$f = [IO.File]::Open($env:FIXTURE_FILE, 'Open', 'Read', 'Read'); try { 'ready'; [void][Console]::ReadLine() } finally { $f.Dispose() }";
  const powershell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
  const child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-Command", command], { env: { ...env, FIXTURE_FILE: file }, stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  try {
    assert.equal(await Promise.race([once(lines, "line").then(([line]) => line), closed.then(() => undefined)]), "ready");
    await work();
  } finally { lines.close(); child.stdin.end(); await closed; }
}

process.env.USERPROFILE = root;
process.env.LOCALAPPDATA = root;
delete process.env.CODEX_HOME;
delete process.env.CODEX_INSTALL_DIR;
try {
  mkdirSync(external);
  writeFileSync(join(external, "keep"), "keep");
  symlinkSync(external, link, "junction");
  for (const file of [first, second]) writeFileSync(file, "installed");
  recordAgentAppInstall(paths, "fixture", "1.0.0");
  // The first path or a later one: what is held open is found before anything is removed.
  for (const held of [first, second]) await whileOpen(held, async () => {
    await assert.rejects(maintainAgentApp(app, "remove", host), stillOpen);
    assert.ok([first, second, link, receipt].every(existsSync));
  });
  assert.equal((await maintainAgentApp(app, "remove", host)).state, "missing");
  assert.ok([first, second, link, receipt].every(file => !existsSync(file)));
  assert.equal(readFileSync(join(external, "keep"), "utf8"), "keep");

  const directory = join(root, "directory"), open = join(directory, "held.exe"), sibling = join(directory, "sibling");
  mkdirSync(directory);
  writeFileSync(open, "installed");
  writeFileSync(sibling, "installed");
  const folderApp = { ...app, install: { ...app.install, remove: { win32: { kind: "paths", paths: ["%USERPROFILE%\\directory"] } as const } } };
  const folderHost = { ...host, program: open, fresh: async () => existsSync(directory) ? { state: "installed", version: "1.0.0" } : { state: "missing" } };
  recordAgentAppInstall(paths, "fixture", "1.0.0");
  await whileOpen(open, async () => {
    await assert.rejects(maintainAgentApp(folderApp, "remove", folderHost), stillOpen);
    assert.ok([open, sibling, receipt].every(existsSync));
  });
  assert.equal((await maintainAgentApp(folderApp, "remove", folderHost)).state, "missing");

  // A virus scanner reads a file of the folder. The removal waits for it, and where it doesn't end nothing is removed.
  const whileRead = async (ms: number, work: () => Promise<void>) => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(open, "installed");
    recordAgentAppInstall(paths, "fixture", "1.0.0");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
    const reader = spawn(process.execPath, ["-e", `const fs = require("fs"), file = fs.openSync(process.env.FIXTURE_FILE, "r"); console.log("reads"); setTimeout(() => fs.closeSync(file), ${ms});`], { env: { ...env, FIXTURE_FILE: open }, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    const ended = once(reader, "close");
    try { assert.match(String((await once(reader.stdout, "data"))[0]), /reads/); await work(); } finally { await ended; }
  };
  await whileRead(800, async () => {
    const began = Date.now();
    assert.equal((await maintainAgentApp(folderApp, "remove", folderHost)).state, "missing");
    assert.ok(Date.now() - began >= 300, `it waited ${Date.now() - began} ms for the reader`);
  });
  await whileRead(6000, async () => {
    await assert.rejects(maintainAgentApp(folderApp, "remove", folderHost), { outcome: "failed", message: "Cotal couldn't remove Fixture. Nothing was removed." });
    assert.ok([open, receipt].every(existsSync));
    assert.deepEqual(readdirSync(root).filter(name => name.startsWith(".cotal-remove-")), [], "and nothing is left beside it");
  });
  assert.equal((await maintainAgentApp(folderApp, "remove", folderHost)).state, "missing");

  const commandDir = join(root, "Programs", "OpenAI", "Codex", "bin"), alternate = join(root, "alternate");
  const release = join(root, ".codex", "packages", "standalone", "releases", "1.0.0", "bin");
  mkdirSync(join(commandDir, ".."), { recursive: true });
  mkdirSync(release, { recursive: true });
  // A real program, so that it can run from this folder.
  copyFileSync(process.execPath, join(release, "codex.exe"));
  symlinkSync(release, commandDir, "junction");
  symlinkSync(release, alternate, "junction");
  const codex = { ...app, name: "codex", requires: ["codex"], install: { ...app.install, remove: { win32: {
    kind: "paths", paths: ["%LOCALAPPDATA%\\Programs\\OpenAI\\Codex\\bin", "%USERPROFILE%\\.codex\\packages\\standalone"],
  } as const } } };
  const program = join(commandDir, "codex.exe"), alternateProgram = join(alternate, "codex.exe");
  const codexHost = { ...host, program, fresh: async () => existsSync(program) ? { state: "installed", version: "1.0.0" } : { state: "missing" } };
  recordAgentAppInstall(paths, "codex", "1.0.0");
  assert.equal(maintenanceOffers(codex, paths, "1.0.0", alternateProgram).remove, undefined);
  await assert.rejects(maintainAgentApp(codex, "remove", { ...codexHost, program: alternateProgram }), /can't remove this copy of Fixture/);
  assert.ok([program, alternateProgram].every(existsSync));
  assert.equal(maintenanceOffers(codex, paths, "1.0.0", program).remove, true);
  // Codex that a person left open in a terminal: nothing is removed, and its command still starts.
  const running = spawn(program, ["-e", "console.log('ready'); setInterval(() => {}, 1000);"], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  const ended = once(running, "close");
  try {
    assert.match(String((await once(running.stdout, "data"))[0]), /ready/);
    await assert.rejects(maintainAgentApp(codex, "remove", codexHost), stillOpen);
    assert.equal(execFileSync(program, ["-p", "40 + 2"], { encoding: "utf8", windowsHide: true }).trim(), "42", "the command still works");
    assert.deepEqual(readdirSync(join(root, ".codex", "packages")), ["standalone"], "and nothing is left beside it");
  } finally { running.kill(); await ended; }
  assert.equal((await maintainAgentApp(codex, "remove", codexHost)).state, "missing");
  assert.ok(!existsSync(commandDir) && !existsSync(release));
  assert.equal(maintenanceOffers(codex, paths, "1.0.0", program).remove, undefined);

  // Claude Code as its installer leaves it: the program, and a folder of versions with somebody's own files around it.
  const around = join(root, ".local", "share", "claude"), versions = join(around, "versions"), claudeBin = join(root, ".local", "bin"), claudeProgram = join(claudeBin, "claude.exe");
  const claude = { ...app, name: "claude", requires: ["claude"], install: { ...app.install, title: "Claude Code", remove: { win32: {
    kind: "paths", paths: ["%USERPROFILE%\\.local\\bin\\claude.exe", "%USERPROFILE%\\.local\\share\\claude\\versions"],
  } as const } } };
  const claudeHost = { ...host, program: claudeProgram, fresh: async () => existsSync(claudeProgram) ? { state: "installed", version: "1.0.0" } : { state: "missing" } };
  const kept = [".credentials.json", "settings.json"].map(name => join(around, name));
  mkdirSync(claudeBin, { recursive: true }); mkdirSync(around, { recursive: true });
  for (const file of [claudeProgram, ...kept]) writeFileSync(file, "keep");
  recordAgentAppInstall(paths, "claude", "1.0.0");
  assert.equal(maintenanceOffers(claude, paths, "1.0.0", claudeProgram).remove, undefined, "a folder without the maker's versions is not its installation");
  await assert.rejects(maintainAgentApp(claude, "remove", claudeHost), { message: "Cotal can't remove this copy of Claude Code. Nothing was removed." });
  mkdirSync(versions); writeFileSync(join(versions, "1.0.0"), "installed");
  assert.equal(maintenanceOffers(claude, paths, "1.0.0", claudeProgram).remove, true);
  // Windows refuses the removal although nothing has the program open, so it isn't called open.
  const icacls = (...args: string[]) => execFileSync(join(process.env.SystemRoot!, "System32", "icacls.exe"), args, { stdio: "pipe", windowsHide: true });
  icacls(claudeProgram, "/deny", "*S-1-1-0:(DE)"); icacls(claudeBin, "/deny", "*S-1-1-0:(DC)");
  try {
    await assert.rejects(maintainAgentApp(claude, "remove", claudeHost), { outcome: "failed", message: "Cotal couldn't remove Claude Code. Nothing was removed." });
    assert.ok([claudeProgram, join(versions, "1.0.0"), ...kept].every(existsSync));
  } finally { icacls(claudeBin, "/remove:d", "*S-1-1-0"); icacls(claudeProgram, "/remove:d", "*S-1-1-0"); }
  // A read-only file is no open program either, and it goes with the others.
  for (const file of [claudeProgram, join(versions, "1.0.0")]) chmodSync(file, 0o444);
  assert.equal((await maintainAgentApp(claude, "remove", claudeHost)).state, "missing");
  assert.ok(!existsSync(claudeProgram) && !existsSync(versions));
  assert.deepEqual([readdirSync(around).sort(), kept.map(file => readFileSync(file, "utf8"))], [[".credentials.json", "settings.json"], ["keep", "keep"]], "what lies beside the versions stays, and nothing else is left");
  // pi as its installer leaves it: four files beside others in one folder, and the versions beside the person's settings.
  const agent = join(root, ".pi", "agent"), piFiles = ["pi", "pi.cmd", "pi.ps1", "pi-launcher.js"], piProgram = join(agent, "bin", "pi.cmd"), piKept = [join(agent, "settings.json"), join(agent, "bin", "fd.exe")];
  const pi = { ...app, name: "pi", requires: ["pi"], install: { ...app.install, title: "pi", remove: { win32: {
    kind: "paths", paths: [...piFiles.map(file => `%USERPROFILE%\\.pi\\agent\\bin\\${file}`), "%USERPROFILE%\\.pi\\agent\\install"],
  } as const } } };
  const piHost = { ...host, program: piProgram.toUpperCase(), fresh: async () => existsSync(piProgram) ? { state: "installed", version: "1.0.0" } : { state: "missing" } };
  mkdirSync(join(agent, "bin"), { recursive: true }); mkdirSync(join(agent, "install", "releases", "1.0.0"), { recursive: true });
  for (const file of [...piFiles.map(name => join(agent, "bin", name)), join(agent, "install", "current-version")]) writeFileSync(file, "installed");
  for (const file of piKept) writeFileSync(file, "keep");
  recordAgentAppInstall(paths, "pi", "1.0.0");
  assert.equal(maintenanceOffers(pi, paths, "1.0.0", first).remove, undefined, "a pi elsewhere on PATH is not this installation");
  assert.equal((await maintainAgentApp(pi, "remove", piHost)).state, "missing");
  assert.deepEqual([readdirSync(agent).sort(), readdirSync(join(agent, "bin"))], [["bin", "settings.json"], ["fd.exe"]], "only pi's own files go");
  console.log("Windows agent app removal: pi beside other files passed");
  console.log("Windows agent app removal: Claude Code beside other files, a refused deletion and read-only files passed");
  console.log("Windows agent app removal: a folder that a scanner reads for a moment, and for longer, passed");
  console.log("Windows agent app removal: held files, directory, junction, alternate Codex and running Codex controls passed");
} finally {
  for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  rmSync(root, { recursive: true, force: true });
}
