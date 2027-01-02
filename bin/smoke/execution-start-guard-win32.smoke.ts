/** When the background service of a kept version doesn't start on Windows, the version before it runs again. Small packages around the built start
 *  file stand in for releases, and each start here is one that Task Scheduler would make. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { executionStore, selectExecutionProgram } from "../cotal.js";
import { retainExecutionGeneration } from "../execution-store.js";
import { completeExecutionTransaction, journalExecutionTransaction, publishExecutionTransaction } from "../execution-transaction.js";

if (process.platform !== "win32") skipSuite("execution-start-guard has these cells for Linux and macOS");

// Only this account may write to its own home folder, as Cotal asks of the folder with its settings.
const repo = join(import.meta.dirname, "../.."), scratch = realpathSync.native(mkdtempSync(join(homedir(), "cotal-guard-win32-")));
const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("COTAL_")));
let cells = 0;
const check = (name: string, holds: unknown, seen: unknown): void => { assert.ok(holds, `${name}: ${JSON.stringify(seen)}`); cells++; console.log(`  ok ${name}`); };
type Outcome = "fail" | "zero" | "confirm" | "kill" | "refused" | "overwritten";
const program = `import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { confirmExecutionStart, dismissExecutionStart, executionStore } from "./cotal.js";
console.log("runs " + JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
const outcome = process.env.TEST_OUTCOME;
const store = executionStore(process.env.TEST_INSTALLED) + "/", record = () => store + readdirSync(store).find(file => file.startsWith(".start-"));
if (outcome === "overwritten") writeFileSync(record(), JSON.stringify({ ...JSON.parse(readFileSync(record(), "utf8")), pid: process.ppid }));
if (outcome === "confirm" || outcome === "overwritten") confirmExecutionStart(process.env.TEST_INSTALLED);
if (outcome === "refused") dismissExecutionStart(process.env.TEST_INSTALLED);
if (outcome === "kill") process.kill(process.pid, "SIGKILL");
else process.exit(outcome === "fail" || outcome === "refused" ? 3 : 0);
`;
const release = (root: string, version: string): string => {
  mkdirSync(join(root, "dist"), { recursive: true });
  cpSync(join(repo, "bin/dist/cotal.js"), join(root, "dist", "cotal.js"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "cotal-ai", version, type: "module", bin: { cotal: "./dist/cotal.js" } }));
  writeFileSync(join(root, "dist", "cotal-program.js"), program);
  return root;
};
/** An installation at 0.1.0 after one update to 0.2.0 that went beside it. */
const installation = (name: string) => {
  const base = join(scratch, name), root = join(base, "npm", "node_modules", "cotal-ai"), local = join(base, "local"), home = join(local, "Cotal");
  mkdirSync(home, { recursive: true });
  release(root, "0.1.0");
  const update = (version: string): void => {
    const journal = journalExecutionTransaction(root, retainExecutionGeneration(root, release(join(base, "npm-staged", version), version)));
    publishExecutionTransaction(root, journal);
    completeExecutionTransaction(root, journal);
  };
  update("0.2.0");
  const service = { COTAL_DAEMON_NATIVE_SERVICE: "1" };
  // No COTAL_HOME: the record belongs in the folder that Cotal uses on Windows.
  const start = (outcome: Outcome, as: Record<string, string> = service) => {
    const run = spawnSync(process.execPath, [join(root, "dist", "cotal.js"), "daemon", "serve"],
      { env: { ...clean, LOCALAPPDATA: local, TEST_INSTALLED: root, TEST_OUTCOME: outcome, ...as }, cwd: base, encoding: "utf8", timeout: 60_000, windowsHide: true });
    return { runs: run.stdout.trim().replace("runs ", ""), err: run.stderr.trim() };
  };
  const starts = (...outcomes: Outcome[]): string => outcomes.map(outcome => start(outcome).runs).join(" ");
  const attempt = () => existsSync(join(home, "update-attempt.json")) ? JSON.parse(readFileSync(join(home, "update-attempt.json"), "utf8")) : undefined;
  const startRecord = (): string => join(executionStore(root), readdirSync(executionStore(root)).find(file => /^\.start-[a-f0-9]{64}\.json$/.test(file))!);
  return { root, update, start, starts, attempt, startRecord };
};
try {
  const one = installation("one"), three = one.starts("fail", "fail", "fail");
  check("the first three starts run the new version", three === "0.2.0 0.2.0 0.2.0" && one.attempt() === undefined, three);
  const fourth = one.start("zero"), recorded = one.attempt();
  check("the fourth runs the version before, and says so", fourth.runs === "0.1.0" && fourth.err.includes("cotal-ai 0.2.0 did not start 3 times; running 0.1.0 again"), fourth);
  check("the update is recorded as failed in the Cotal folder of this account, and isn't installed again by itself", recorded?.version === "0.2.0" && recorded.failures === 2 && recorded.fallback?.to === "0.1.0"
    && recorded.result === "Cotal 0.2.0 did not start, so Cotal went back to 0.1.0. Run `cotal update --self` to try 0.2.0 again, or wait for a newer version.", recorded);
  check("every later start and every command run it too", one.starts("zero", "fail") === "0.1.0 0.1.0" && selectExecutionProgram(one.root).root === one.root, selectExecutionProgram(one.root));
  one.update("0.3.0");
  const next = one.starts("fail", "fail", "fail", "zero");
  check("a newer version gets its own three starts, and goes back to the one that worked", next === "0.3.0 0.3.0 0.3.0 0.1.0", next);

  const two = installation("two"), answered = two.starts("fail", "fail", "confirm", "fail", "fail", "fail", "fail");
  check("a version that has answered once is never left", answered === Array(7).fill("0.2.0").join(" ") && two.attempt() === undefined, answered);

  const stopped = installation("stopped"), ends = stopped.starts("fail", "kill", "zero", "fail", "kill", "kill");
  check("a start that was ended from outside or ended well isn't counted", ends === Array(6).fill("0.2.0").join(" ") && stopped.attempt() === undefined, ends);
  const byHand = [1, 2, 3].map(() => stopped.start("fail", {}).runs).join(" ");
  check("neither is one that Task Scheduler didn't make", byHand === "0.2.0 0.2.0 0.2.0" && stopped.starts("fail", "zero") === "0.2.0 0.1.0", byHand);

  const refused = installation("refused"), served = refused.starts("refused", "refused", "refused", "refused", "fail", "fail", "refused", "fail");
  check("a start refused because another service of this home runs isn't counted", served === Array(8).fill("0.2.0").join(" ") && refused.attempt() === undefined
    && refused.starts("zero") === "0.1.0", served);

  const shared = installation("shared"), both = shared.starts("fail", "fail", "overwritten", "fail", "fail", "fail", "fail");
  check("a service that answered keeps its version, also when another account's start has written over its record", both === Array(7).fill("0.2.0").join(" ") && shared.attempt() === undefined, both);

  const held = installation("held");
  held.start("fail");
  const scanner = spawn("powershell.exe", ["-NoProfile", "-Command", "$f = [IO.File]::Open($env:HELD_FILE, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); Start-Sleep -Milliseconds 900; $f.Close()"],
    { env: { ...clean, HELD_FILE: held.startRecord() }, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  await new Promise<void>((ready, failed) => { scanner.stdout.once("data", () => ready()); scanner.once("error", failed); });
  const during = held.start("fail"), after = held.starts("fail", "zero");
  check("a start is counted while another program has the record open for a moment", during.runs === "0.2.0" && during.err === "" && after === "0.2.0 0.1.0", { during, after });
} finally { rmSync(scratch, { recursive: true, force: true, maxRetries: 10 }); }
console.log(`execution start guard on Windows: ${cells} checks passed`);
emitSentinel({ cells, passed: cells, failed: 0 });
