/** The versions that Cotal keeps beside npm's package, on Windows: how one is made, selected, checked at a start and taken back. Small packages around
 *  the built start file stand in for a release, and no npm runs. */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { claimGlobalNpmUpdateLock } from "@cotal-ai/workspace";
import { executionDescriptorPath, executionStore, selectExecutionProgram } from "../cotal.js";
import { cleanupExecutionStore } from "../execution-store.js";
import { assertExecutionDestination, completeExecutionTransaction, executionStagingPrefix, journalExecutionTransaction, publishExecutionTransaction, retainExecutionGeneration } from "../execution-transaction.js";

if (process.platform !== "win32") skipSuite("npm's folder has this shape only on Windows");
if (process.env.STORE_SUITE_CLAIM) {
  // Another update of the same installation, until its parent closes its input.
  claimGlobalNpmUpdateLock(process.env.STORE_SUITE_CLAIM);
  process.stdout.write("claimed\n");
  await new Promise<void>(done => process.stdin.resume().once("end", () => done()));
  process.exit(0);
}

const repo = join(import.meta.dirname, "../.."), scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "cotal-store-win32-")));
const prefix = join(scratch, "npm"), installed = join(prefix, "node_modules", "cotal-ai"), entry = join(installed, "dist", "cotal.js");
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("COTAL_")));
let cells = 0, last: { status: number | null; out: string; err: string } | undefined;
const check = (name: string, holds: unknown, seen: unknown = last): void => { assert.ok(holds, `${name}: ${JSON.stringify(seen)}`); cells++; console.log(`  ok ${name}`); };
/** A release: its program loads one of its two modules. */
const release = (root: string, version: string): string => {
  mkdirSync(join(root, "dist"), { recursive: true });
  cpSync(join(repo, "bin/dist/cotal.js"), join(root, "dist", "cotal.js"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "cotal-ai", version, type: "module", bin: { cotal: "./dist/cotal.js" } }));
  writeFileSync(join(root, "dist", "cotal-program.js"), "import { version } from './loaded.js'; console.log(`runs ${version}`);\n");
  writeFileSync(join(root, "dist", "loaded.js"), `export const version = ${JSON.stringify(version)};\n`);
  writeFileSync(join(root, "dist", "other.js"), "export {};\n");
  writeFileSync(join(root, "dist", "notes.txt"), "notes\n");
  return root;
};
const start = (...args: string[]) => {
  const run = spawnSync(process.execPath, [entry, ...args], { env, cwd: scratch, encoding: "utf8", timeout: 60_000, windowsHide: true });
  return last = { status: run.status, out: run.stdout.trim(), err: run.stderr.trim() };
};
const runs = (version: string, ...args: string[]): boolean => { const s = start(...(args.length ? args : ["--version"])); return s.status === 0 && s.out === `runs ${version}`; };
const refused = (file: string, ...args: string[]): boolean => { const s = start(...args); return s.status === 1 && s.out === "" && s.err.includes(`retained execution inventory differs${file}`); };
/** Runs `during` with other bytes in `file`, then puts the old ones back. */
const damaged = (file: string, during: () => void): void => { const bytes = readFileSync(file); writeFileSync(file, `${bytes.toString("utf8")}// damaged\n`); try { during(); } finally { writeFileSync(file, bytes); } };
/** Opens `file` in another program that lets nobody replace it, for a while. */
const held = async (file: string, ms: number): Promise<Promise<void>> => {
  const child = spawn("powershell.exe", ["-NoProfile", "-Command", "$f = [IO.File]::Open($env:HELD_FILE, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); Start-Sleep -Milliseconds $env:HELD_MS; $f.Close()"],
    { env: { ...env, HELD_FILE: file, HELD_MS: String(ms) }, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  const ended = new Promise<void>(done => child.once("exit", () => done()));
  await new Promise<void>((ready, failed) => { child.stdout.once("data", () => ready()); child.once("error", failed); });
  return ended;
};
try {
  release(installed, "0.1.0");
  const store = executionStore(installed);
  check("without a kept version npm's package runs, and no folder is made", runs("0.1.0") && !existsSync(store));

  const rights = (...change: string[]): void => { execFileSync("icacls", [prefix, ...change], { stdio: "ignore", windowsHide: true }); };
  rights("/deny", `${userInfo().username}:(AD,WD)`);
  try {
    assert.throws(() => assertExecutionDestination(installed), (error: Error) => error.message.includes(`"Run as administrator": npm install -g --prefix "${prefix}" cotal-ai@latest`));
  } finally { rights("/remove:d", userInfo().username); }
  check("npm's folder that this account can't write to is refused with the administrator's command, and nothing is written", readdirSync(prefix).join() === "node_modules", readdirSync(prefix));
  assertExecutionDestination(installed);
  check("with the rights back it is accepted, and the check leaves nothing", readdirSync(prefix).join() === "node_modules", readdirSync(prefix));

  const elsewhere = join(scratch, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, store, "junction");
  assert.throws(() => executionStagingPrefix(installed), /unsafe execution generation store/);
  assert.throws(() => retainExecutionGeneration(installed, release(join(scratch, "0.2.0"), "0.2.0")), /unsafe execution generation store/);
  check("a folder for kept versions that is a junction is refused, and nothing is written behind it", readdirSync(elsewhere).length === 0);
  rmSync(store);

  const staging = executionStagingPrefix(installed);
  check("npm gets its private prefix inside npm's own folder", store === join(prefix, ".cotal-generations") && dirname(staging) === store);
  rmSync(staging, { recursive: true });

  const first = retainExecutionGeneration(installed, join(scratch, "0.2.0")), journal = journalExecutionTransaction(installed, first);
  check("a kept version that is not switched to yet changes no start", dirname(dirname(first.root)) === store && runs("0.1.0"));
  publishExecutionTransaction(installed, journal);
  check("after the switch the kept version runs", runs("0.2.0") && selectExecutionProgram(installed).root === first.root);
  check("npm's own files stay as they are", readFileSync(join(installed, "dist", "loaded.js"), "utf8").includes("0.1.0") && readFileSync(join(installed, "package.json"), "utf8").includes("0.1.0"));

  const loaded = join(first.root, "dist", "loaded.js"), other = join(first.root, "dist", "other.js");
  damaged(loaded, () => check("a damaged module ends a short command before it runs", refused(": dist/loaded.js", "--version")));
  damaged(other, () => {
    check("a short command that doesn't load the damaged module runs", runs("0.2.0"));
    for (const words of [["daemon", "serve"], ["__daemon-manager", "--space", "demo"], ["__daemon-deliver"], ["up"], ["web"], ["history", "--follow"]])
      check(`\`${words.join(" ")}\` stays, so it verifies every file and refuses`, refused("", ...words));
  });
  damaged(join(first.root, "dist", "notes.txt"), () => check("a damaged file that is no module ends every start", refused(": dist/notes.txt", "--version")));
  renameSync(other, `${other}.gone`);
  check("a file that is missing or too many ends every start", refused(": dist/other.js", "--version"));
  renameSync(`${other}.gone`, other);
  check("with every file back in place all of them start again", runs("0.2.0") && runs("0.2.0", "daemon", "serve"));

  const second = retainExecutionGeneration(installed, release(join(scratch, "0.3.0"), "0.3.0")), secondJournal = journalExecutionTransaction(installed, second);
  for (const [what, file] of [["the record of the selected version", executionDescriptorPath(installed)], ["the start file", entry]] as const) {
    const ended = await held(file, 1_500);
    publishExecutionTransaction(installed, secondJournal);
    await ended;
    check(`the switch waits while another program has ${what} open`, runs("0.3.0"));
    publishExecutionTransaction(installed, secondJournal, true);
    check("and taking it back selects the version before", runs("0.2.0"));
  }

  renameSync(store, `${store}.real`);
  symlinkSync(`${store}.real`, store, "junction");
  const through = start("--version");
  check("a start refuses a folder for kept versions that became a junction", through.status === 1 && through.out === "" && through.err.includes("unsafe execution generation directory"));
  assert.throws(() => publishExecutionTransaction(installed, journal, true), /outside this installation/);
  rmSync(store);
  renameSync(`${store}.real`, store);
  check("and taking a version back refuses it too, and changes nothing", runs("0.2.0"));

  const outside = join(scratch, "outside"), warnings: string[] = [], clean = (): void => { warnings.length = 0; cleanupExecutionStore(installed, line => warnings.push(line)); };
  const names = (): string => readdirSync(store).filter(name => /^\.(?:installing|preparing|transaction)-/.test(name)).sort().join(" ");
  mkdirSync(outside);
  writeFileSync(join(outside, "kept"), "");
  for (const name of [".installing-Cut001", ".preparing-Cut002"]) {
    mkdirSync(join(store, name, "node_modules", "cotal-ai"), { recursive: true });
    writeFileSync(join(store, name, "node_modules", "cotal-ai", "part"), "downloaded");
  }
  symlinkSync(outside, join(store, ".installing-Cut001", "link"), "junction");
  const journals = [journal, secondJournal].map(path => dirname(path).slice(store.length + 1)).sort().join(" "), left = names();
  const update = spawn(process.execPath, [...process.execArgv, import.meta.filename], { env: { ...env, STORE_SUITE_CLAIM: dirname(installed) }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  await new Promise<void>((ready, failed) => { update.stdout.once("data", () => ready()); update.once("exit", code => failed(new Error(`the other update ended with ${code}`))); });
  clean();
  check("while another update runs, nothing is removed", names() === left && warnings.length === 0, warnings);
  await new Promise<void>(done => { update.removeAllListeners("exit"); update.once("exit", () => done()); update.stdin.end(); });
  clean();
  check("what a cut-off update staged is removed, and a folder that it links to is not", names() === journals && existsSync(join(outside, "kept")), { names: names(), warnings });
  check("the kept versions stay, and the selected one runs", existsSync(first.root) && existsSync(second.root) && runs("0.2.0"));

  publishExecutionTransaction(installed, journal, true);
  check("taking the first version back leaves npm's package running", runs("0.1.0") && !existsSync(executionDescriptorPath(installed)));

  completeExecutionTransaction(installed, journal);
  clean();
  check("the record of a finished switch goes, and one that isn't finished stays", names() === dirname(secondJournal).slice(store.length + 1), { names: names(), warnings });
  completeExecutionTransaction(installed, secondJournal);
  symlinkSync(outside, join(store, ".installing-Link03"), "junction");
  clean();
  check("a link with such a name is left alone and named", names() === ".installing-Link03" && existsSync(join(outside, "kept")) && warnings.join("").includes(".installing-Link03"), { names: names(), warnings });
} finally { rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
console.log(`execution store on Windows: ${cells} checks passed`);
emitSentinel({ cells, passed: cells, failed: 0 });
