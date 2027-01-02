/** Which kept versions go on Windows, and which stay: the selected one, the one before it, and one that a program or an agent still runs or has open.
 *  Small packages stand in for releases. Their programs start through the real start file, which records them. */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { executionInventory, executionStore } from "../cotal.js";
import { retireSupersededGenerations } from "../execution-retire.js";
import { retainExecutionGeneration } from "../execution-store.js";
import { completeExecutionTransaction, journalExecutionTransaction, publishExecutionTransaction } from "../execution-transaction.js";

if (process.platform !== "win32") skipSuite("execution-start-guard has these cells for Linux and macOS");

// Only this account may write to its own home folder, as Cotal asks of the folder with its settings.
const repo = join(import.meta.dirname, "../.."), scratch = realpathSync.native(mkdtempSync(join(homedir(), "cotal-retire-win32-")));
const installed = join(scratch, "npm", "node_modules", "cotal-ai"), entry = join(installed, "dist", "cotal.js"), store = executionStore(installed), running = join(store, ".running");
for (const key of Object.keys(process.env)) if (key.toUpperCase().startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_HOME = join(scratch, "home");
process.env.XDG_CONFIG_HOME = join(scratch, "config");
let cells = 0;
const lines: string[] = [], children = new Set<ChildProcess>();
const ids = (): string[] => readdirSync(store).filter(name => /^[a-f0-9]{32}$/.test(name));
const versionOf = (id: string): string => JSON.parse(readFileSync(join(store, id, "cotal-ai", "package.json"), "utf8")).version;
const versions = (): string => ids().map(versionOf).sort().join(" ");
const idOf = (version: string): string => ids().find(id => versionOf(id) === version)!;
const recorded = (): string[] => { try { return readdirSync(running); } catch { return []; } };
const records = (id: string): string[] => recorded().filter(name => name.startsWith(id));
const read = (id: string): Record<string, unknown> => JSON.parse(readFileSync(join(running, records(id)[0]!), "utf8"));
const check = (name: string, holds: unknown): void => { assert.ok(holds, `${name}: ${JSON.stringify({ kept: versions(), lines, records: recorded() })}`); cells++; console.log(`  ok ${name}`); };
const release = (root: string, version: string, marked = true): string => {
  mkdirSync(join(root, "dist"), { recursive: true });
  cpSync(join(repo, "bin/dist/cotal.js"), join(root, "dist", "cotal.js"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "cotal-ai", version, type: "module", bin: { cotal: "./dist/cotal.js" }, cotalRunningRecords: 1, ...(marked ? { cotalRunningRecordsOnWindows: 1 } : {}) }));
  writeFileSync(join(root, "dist", "cotal-program.js"), `console.log("runs ${version}");\nif (process.argv[2] === "serve") process.stdin.resume().once("end", () => process.exit(0));\n`);
  return root;
};
const update = (version: string, marked = true): void => {
  const journal = journalExecutionTransaction(installed, retainExecutionGeneration(installed, release(join(scratch, "npm-staged", version), version, marked)));
  publishExecutionTransaction(installed, journal);
  completeExecutionTransaction(installed, journal);
};
const retire = async (): Promise<number> => {
  const later: Promise<unknown>[] = [];
  lines.length = 0;
  const gone = retireSupersededGenerations(installed, line => lines.push(line), later).length;
  // The last one gives the update lock back.
  for (const end of later) await end;
  return gone;
};
const runs = (version: string): string => `kept Cotal ${version}: a program started from it still runs, or its end could not be shown`;
const started = async (child: ChildProcess, says: string): Promise<ChildProcess> => {
  children.add(child);
  assert.equal(String((await once(child.stdout!, "data"))[0]).trim(), says);
  return child;
};
/** A program that stays and runs the selected version, as a Manager without agents does. It ends when its input does. */
const program = (version: string): Promise<ChildProcess> =>
  started(spawn(process.execPath, [entry, "serve"], { cwd: scratch, stdio: ["pipe", "pipe", "inherit"], windowsHide: true }), `runs ${version}`);
/** A Manager of another Cotal home that runs the kept `version` and has started the process `agent`. */
const managerOf = (agent: number, version: string): Promise<ChildProcess> => started(spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
  const [logicalEntry, loadedEntry, workspace, agent] = process.argv.slice(1);
  Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze({ logicalEntry, launchEntry: logicalEntry, loadedEntry }) });
  const { retainConnectorSeat } = await import(workspace);
  (await retainConnectorSeat("manager", "agent")).launched(Number(agent));
  console.log("recorded");
  process.stdin.resume();
`, entry, join(store, idOf(version), "cotal-ai", "dist", "cotal.js"), import.meta.resolve("@cotal-ai/workspace"), String(agent)],
  { cwd: join(repo, "bin"), env: { ...process.env, COTAL_HOME: join(scratch, "home-2"), XDG_CONFIG_HOME: join(scratch, "config-2") }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true }), "recorded");
const ended = async (child: ChildProcess, end: () => void): Promise<void> => { const exit = once(child, "exit"); end(); await exit; children.delete(child); };
try {
  release(installed, "0.1.0");
  update("0.2.0");
  const first = idOf("0.2.0"), quiet = await program("0.2.0");
  for (const version of ["0.3.0", "0.4.0", "0.5.0"]) update(version);
  check("a Manager that runs from a kept version without an agent keeps it, and a version that nothing runs goes", await retire() === 1 && versions() === "0.2.0 0.4.0 0.5.0" && lines.includes(runs("0.2.0")));
  check("its record has the computer and the process", records(first).length === 1 && JSON.stringify(Object.keys(read(first)).sort()) === '["host","pid","v"]' && read(first).pid === quiet.pid && read(first).host === hostname());
  await ended(quiet, () => quiet.stdin!.end());
  check("a program that ends takes its record along", records(first).length === 0);
  const put = join(running, `${first}-${"1".repeat(32)}.json`);
  for (const [which, record] of [
    ["that can't be read", "{"],
    ["of another computer", JSON.stringify({ v: 1, host: `${hostname()}-2`, pid: 2147483644 })],
    ["of a start that has not named its process", JSON.stringify({ v: 1, host: hostname() })],
    ["whose process number another process has now", JSON.stringify({ v: 1, host: hostname(), pid: process.pid })],
  ] as const) {
    writeFileSync(put, record);
    check(`a record ${which} keeps the version`, await retire() === 0 && versions() === "0.2.0 0.4.0 0.5.0" && lines.includes(runs("0.2.0")));
  }
  writeFileSync(put, JSON.stringify({ v: 1, host: hostname(), pid: process.pid, start: "1" }));
  check("a process number with another creation time keeps nothing", await retire() === 1 && versions() === "0.4.0 0.5.0" && !existsSync(put));

  const killed = await program("0.5.0"), second = idOf("0.5.0");
  for (const version of ["0.6.0", "0.7.0"]) update(version);
  await ended(killed, () => killed.kill());
  check("a program that is killed leaves its record", records(second).length === 1);
  check("its version goes, because Windows lists no such process, and so does the record", await retire() === 2 && versions() === "0.6.0 0.7.0" && records(second).length === 0);

  const agent = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  children.add(agent);
  const third = idOf("0.6.0"), manager = await managerOf(agent.pid!, "0.6.0");
  check("an agent's record has its creation time and no boot number", records(third).length === 1 && read(third).pid === agent.pid && /^\d+$/.test(String(read(third).start)) && read(third).boot === undefined);
  await ended(manager, () => manager.kill());
  update("0.8.0");
  check("an agent keeps its version after its Manager was killed, also one of another Cotal home", await retire() === 0 && versions() === "0.6.0 0.7.0 0.8.0" && lines.includes(runs("0.6.0")));
  await ended(agent, () => agent.stdin!.end());
  check("the version goes once the agent has ended", await retire() === 1 && versions() === "0.7.0 0.8.0");

  update("0.9.0");
  const old = join(store, idOf("0.7.0")), before = JSON.stringify(executionInventory(join(old, "cotal-ai")));
  const outside = join(scratch, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "kept.txt"), "kept");
  const other = spawn("powershell.exe", ["-NoProfile", "-Command", "$f = [IO.File]::Open($env:HELD_FILE, 'Open', 'Read', 'ReadWrite'); [Console]::Out.WriteLine('held'); [void][Console]::In.ReadLine(); $f.Close()"],
    { env: { ...process.env, HELD_FILE: join(old, "cotal-ai", "dist", "cotal-program.js") }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  await started(other, "held");
  check("a version stays whole while another program has one of its files open", await retire() === 0 && versions() === "0.7.0 0.8.0 0.9.0"
    && JSON.stringify(executionInventory(join(old, "cotal-ai"))) === before && lines.includes("kept Cotal 0.7.0: another program has one of its files open"));
  await ended(other, () => other.stdin.end("\n"));
  symlinkSync(outside, join(old, "cotal-ai", "dist", "link"), "junction");
  const real = `${running}-real`;
  renameSync(running, real);
  symlinkSync(real, running, "junction");
  await retire();
  check("a junction in the place of the records keeps every version", versions() === "0.7.0 0.8.0 0.9.0");
  rmSync(running, { recursive: true });
  // Nobody can write a record now, and the clean-up can't write its mark there either.
  writeFileSync(running, "");
  const mute = await program("0.9.0");
  await retire();
  check("a program that can't write its record runs, and no version goes then", mute.exitCode === null && versions() === "0.7.0 0.8.0 0.9.0");
  await ended(mute, () => mute.stdin!.end());
  rmSync(running);
  renameSync(real, running);
  check("the version goes once nothing has it open, and a folder that it links to stays", await retire() === 1 && versions() === "0.8.0 0.9.0" && !existsSync(old) && readFileSync(join(outside, "kept.txt"), "utf8") === "kept");

  const going = await program("0.9.0"), fourth = idOf("0.9.0");
  for (const version of ["0.10.0", "0.11.0"]) update(version);
  const aside = (id: string): string => join(store, `.removing-${id}`), cut = idOf("0.8.0");
  renameSync(join(store, cut), aside(cut));
  rmSync(join(aside(cut), "cotal-ai", "package.json"));
  await ended(going, () => going.kill());
  renameSync(join(store, fourth), aside(fourth));
  writeFileSync(join(running, records(fourth)[0]!), JSON.stringify({ v: 1, host: hostname(), pid: process.pid }));
  check("what a removal that was cut off left goes, and a version that a program runs comes back", await retire() === 0 && versions() === "0.10.0 0.11.0 0.9.0" && !readdirSync(store).some(name => name.startsWith(".removing-")));
  rmSync(join(running, records(fourth)[0]!));
  update("0.12.0", false);
  for (const version of ["0.13.0", "0.14.0"]) update(version);
  check("a version whose programs make no record on Windows stays", await retire() === 3 && versions() === "0.12.0 0.13.0 0.14.0" && lines.some(line => line.startsWith("kept Cotal 0.12.0: that version does not record")));
  check("the selected version runs", spawnSync(process.execPath, [entry, "--version"], { cwd: scratch, encoding: "utf8", windowsHide: true }).stdout.trim() === "runs 0.14.0");
  check("and a short command leaves no record", records(idOf("0.14.0")).length === 0);
} finally {
  for (const child of children) child.kill();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
console.log(`old versions on Windows: ${cells} checks passed`);
emitSentinel({ cells, passed: cells, failed: 0 });
