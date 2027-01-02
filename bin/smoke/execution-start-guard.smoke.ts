import "@cotal-ai/smoke-kit";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs, { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { retainExecutionGeneration } from "../execution-store.js";
import { completeExecutionTransaction, journalExecutionTransaction, publishExecutionTransaction } from "../execution-transaction.js";
import { retireSupersededGenerations } from "../execution-retire.js";
import { retireSupersededExecutionDescriptor } from "../execution-transaction.js";
import { executionDescriptorPath, executionStore, selectExecutionProgram } from "../cotal.js";

process.umask(0o022);
if (process.platform !== "linux" && process.platform !== "darwin") {
  console.log("execution start guard: execution-start-guard-win32 has these cells for Windows");
  process.exit(0);
}
const repo = join(import.meta.dirname, "../..");
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
const { engines } = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8"));
const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "execution-start-guard-")));
let checks = 0;
const check = (label: string, run: () => void): void => { run(); checks++; console.log(`✓ ${label}`); };

/** What the retained program does at a start: exit with an error, exit cleanly, answer, be stopped from outside, keep running, be
 *  refused because another process serves this home, or answer after another start has written over its record. */
type Outcome = "fail" | "zero" | "confirm" | "kill" | "term" | "stay" | "refused" | "overwritten";
const program = [
  "import { readFileSync, readdirSync, writeFileSync, writeSync } from 'node:fs';",
  "import { confirmExecutionStart, dismissExecutionStart, executionStore } from './cotal.js';",
  "const outcome = process.env.TEST_OUTCOME;",
  "const record = () => executionStore(process.env.TEST_INSTALLED) + '/' + readdirSync(executionStore(process.env.TEST_INSTALLED)).find(file => file.startsWith('.start-'));",
  "if (outcome === 'overwritten') writeFileSync(record(), JSON.stringify({ ...JSON.parse(readFileSync(record(), 'utf8')), pid: process.ppid }));",
  "if (outcome === 'confirm' || outcome === 'overwritten') confirmExecutionStart(process.env.TEST_INSTALLED);",
  "if (outcome === 'refused') dismissExecutionStart(process.env.TEST_INSTALLED);",
  "const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;",
  "writeSync(1, 'retained ' + version + '\\n');",
  "if (outcome === 'kill') process.kill(process.pid, 'SIGKILL');",
  "else if (outcome === 'term') process.kill(process.pid, 'SIGTERM');",
  "else if (outcome === 'stay') setInterval(() => {}, 1000);",
  "else process.exit(outcome === 'zero' ? 0 : 3);",
].join("\n");

function packageAt(directory: string, version: string, body: string): void {
  mkdirSync(join(directory, "dist"), { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "cotal-ai", version, type: "module", bin: { cotal: "./dist/cotal.js" }, cotalRunningRecords: 1, engines }));
  cpSync(join(repo, "bin/dist/cotal.js"), join(directory, "dist/cotal.js"));
  chmodSync(join(directory, "dist/cotal.js"), 0o644);
  writeFileSync(join(directory, "dist/cotal-program.js"), body);
}

/** An installation at 0.1.0 after `updates` retained updates, each published the way the updater does it. The
 *  retained program of version 0.N.0 prints its version and behaves as the test's outcome says. `more` adds files to each. */
function installation(name: string, updates = 1, more: (directory: string) => void = () => {}) {
  const base = join(scratch, name), root = join(base, "prefix/lib/node_modules/cotal-ai"), home = join(base, "home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  packageAt(root, "0.1.0", "console.log('initial'); process.exit(0);");
  const publish = (update: number): void => {
    const source = join(base, `source-${update}`, "cotal-ai");
    packageAt(source, `0.${update + 1}.0`, program);
    more(source);
    const journal = journalExecutionTransaction(root, retainExecutionGeneration(root, source));
    publishExecutionTransaction(root, journal);
    completeExecutionTransaction(root, journal);
  };
  for (let update = 1; update <= updates; update++) publish(update);
  const env = (extra: Record<string, string>) => ({
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
    COTAL_HOME: home, COTAL_DAEMON_NATIVE_SERVICE: "1", TEST_INSTALLED: root, ...extra,
  });
  const start = (outcome: Outcome, extra: Record<string, string> = {}, argv = ["daemon", "serve"]) =>
    spawnSync(process.execPath, [join(root, "dist/cotal.js"), ...argv], { env: env({ TEST_OUTCOME: outcome, ...extra }), cwd: base, encoding: "utf8", timeout: 30_000 });
  /** Start the installed command and leave it running. */
  const run = (extra: Record<string, string>, argv: string[]): ChildProcess =>
    spawn(process.execPath, [join(root, "dist/cotal.js"), ...argv], { env: env({ TEST_OUTCOME: "stay", COTAL_DAEMON_NATIVE_SERVICE: "0", ...extra }), cwd: base, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
  const attempt = () => existsSync(join(home, "update-attempt.json")) ? JSON.parse(readFileSync(join(home, "update-attempt.json"), "utf8")) : undefined;
  const generations = () => readdirSync(executionStore(root)).filter(entry => /^[a-f0-9]{32}$/.test(entry));
  return { root, home, base, start, run, attempt, publish, generations };
}

const versionOf = (root: string, id: string): string => JSON.parse(readFileSync(join(executionStore(root), id, "cotal-ai/package.json"), "utf8")).version;
/** The settings of a second Cotal home of the same account. The suite's clean-up never reads them. */
const secondHome = (base: string) => ({ HOME: join(base, "second"), COTAL_HOME: join(base, "second/.cotal"), XDG_CONFIG_HOME: join(base, "second/config") });
/** Wait until a program has printed `text`, and return all it has printed on that stream. */
async function printed(child: ChildProcess, stream: "stdout" | "stderr", text: string): Promise<string> {
  let all = "";
  child[stream]!.on("data", chunk => { all += String(chunk); });
  for (const end = Date.now() + 60_000; !all.includes(text);) {
    assert.ok(Date.now() < end && child.exitCode === null, `waiting for ${JSON.stringify(text)} on ${stream}, got ${JSON.stringify(all)}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return all;
}
async function killed(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const over = once(child, "exit");
  child.kill("SIGKILL");
  await over;
}
/** What a Manager of the kept version `id` does at an agent's start, in a process that then ends. Without a pid it ends before the agent has a process. */
function managerStart(root: string, id: string, env: Record<string, string>, pid?: number) {
  return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    const [logicalEntry, loadedEntry, workspace, pid] = process.argv.slice(1);
    Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze({ logicalEntry, launchEntry: logicalEntry, loadedEntry }) });
    const { retainConnectorSeat } = await import(workspace);
    const seat = await retainConnectorSeat("manager", "agent");
    if (pid) seat.launched(Number(pid));
    console.log(seat.active);
  `, join(root, "dist/cotal.js"), join(executionStore(root), id, "cotal-ai/dist/cotal.js"), import.meta.resolve("@cotal-ai/workspace"), ...(pid ? [String(pid)] : [])],
  { cwd: join(repo, "bin"), env: { ...cleanEnv, ...env }, encoding: "utf8", timeout: 60_000 });
}

try {
  check("three starts that end with an error leave the generation on the fourth, once, and say so", () => {
    const { root, home, start, attempt } = installation("failing");
    writeFileSync(join(home, "update-attempt.json"), JSON.stringify({ version: "0.2.0", failures: 0, result: "updated to 0.2.0", next: 1, deferred: "waiting for agents" }));
    for (let index = 1; index <= 3; index++) assert.equal(start("fail").stdout.trim(), "retained 0.2.0", `start ${index} still runs the new generation`);
    assert.equal(attempt().result, "updated to 0.2.0", "nothing is recorded before the third failure");
    const fourth = start("fail");
    assert.equal(fourth.stdout.trim(), "initial", fourth.stderr);
    assert.match(fourth.stderr, /cotal-ai 0\.2\.0 did not start 3 times; running 0\.1\.0 again/);
    const recorded = attempt();
    assert.equal(recorded.version, "0.2.0");
    assert.equal(recorded.failures, 2, "the automatic update does not install the same version again");
    assert.equal(recorded.result, "Cotal 0.2.0 did not start, so Cotal went back to 0.1.0. It will not install 0.2.0 again by itself; a newer version will be taken when there is one.");
    assert.equal(recorded.deferred, undefined, "a wait for agents does not outlive the fallback");
    assert.ok(recorded.next > Date.now() + 23 * 3600_000, "the next attempt is a day away, as the sentence says");
    assert.deepEqual({ ...recorded.fallback, at: undefined }, { version: "0.2.0", to: "0.1.0", reason: "3 starts in a row ended with an error before the daemon answered", at: undefined });
    assert.equal(start("fail").stdout.trim(), "initial", "the next start does not switch again");
    assert.equal(selectExecutionProgram(root).root, root, "every caller selects the installed tree now");
    assert.equal(existsSync(executionDescriptorPath(root)), true, "the descriptor is not deleted, so no race with an update can lose a newer one");
  });
  check("with automatic updates off the sentence names the command that tries again, which is the one that installs", () => {
    const { home, start, attempt } = installation("manual-sentence");
    writeFileSync(join(home, "update-settings.json"), JSON.stringify({ v: 1, auto: false, notify: true }));
    for (let index = 1; index <= 4; index++) start("fail");
    assert.equal(attempt().result, "Cotal 0.2.0 did not start, so Cotal went back to 0.1.0. Run `cotal update --self` to try 0.2.0 again, or wait for a newer version.");
  });
  check("after a second update a failing generation goes back to the one it replaced, not to the first install", () => {
    const { root, start, attempt, generations } = installation("second", 2);
    assert.equal(generations().length, 2);
    for (let index = 1; index <= 3; index++) assert.equal(start("fail").stdout.trim(), "retained 0.3.0");
    const fourth = start("fail");
    assert.equal(fourth.stdout.trim(), "retained 0.2.0", fourth.stderr);
    assert.match(attempt().result, /Cotal 0\.3\.0 did not start, so Cotal went back to 0\.2\.0\./);
    assert.equal(selectExecutionProgram(root).root.endsWith("cotal-ai") && selectExecutionProgram(root).root !== root, true, "the replaced retained generation is selected");
  });
  check("a descriptor written before this change has no previous generation, so a second update cannot be left and says why", () => {
    const { root, start, attempt } = installation("old-updater", 2);
    const file = executionDescriptorPath(root), descriptor = JSON.parse(readFileSync(file, "utf8"));
    delete descriptor.previous;
    writeFileSync(file, JSON.stringify(descriptor));
    for (let index = 1; index <= 3; index++) start("fail");
    const fourth = start("fail");
    assert.equal(fourth.stdout.trim(), "retained 0.3.0", "nothing is switched when the previous generation cannot be verified");
    assert.match(fourth.stderr, /cannot be left: no previous generation is recorded for this one/);
    assert.match(attempt().result, /did not start, and Cotal could not go back: no previous generation is recorded/);
    assert.equal(attempt().fallback.to, undefined);
  });
  check("a version that a clean-up has moved aside still counts, so the installed one is not mistaken for the release before", () => {
    const { root, start, attempt, generations } = installation("moved-aside", 2);
    const file = executionDescriptorPath(root), descriptor = JSON.parse(readFileSync(file, "utf8"));
    delete descriptor.previous;
    writeFileSync(file, JSON.stringify(descriptor));
    const earlier = generations().find(id => id !== descriptor.generation.id)!;
    renameSync(join(executionStore(root), earlier), join(executionStore(root), `.removing-${earlier}`));
    for (let index = 1; index <= 3; index++) start("fail");
    const fourth = start("fail");
    assert.equal(fourth.stdout.trim(), "retained 0.3.0");
    assert.match(fourth.stderr, /cannot be left: no previous generation is recorded for this one/);
    assert.equal(attempt().fallback.to, undefined);
  });
  check("an update published after the fallback is selected and counted afresh; the stale mark never applies to it", () => {
    const { root, start, publish, attempt } = installation("republish");
    for (let index = 1; index <= 4; index++) start("fail");
    assert.equal(start("fail").stdout.trim(), "initial");
    publish(2);
    assert.equal(selectExecutionProgram(root).retained, true);
    assert.equal(start("confirm").stdout.trim(), "retained 0.3.0");
    for (let index = 1; index <= 5; index++) assert.equal(start("fail").stdout.trim(), "retained 0.3.0", `confirmed start ${index}`);
    assert.equal(attempt().fallback.version, "0.2.0", "the earlier fallback record is untouched");
  });
  check("starts that are stopped from outside are not counted, however many there are", () => {
    const { start, attempt } = installation("stopped");
    for (let index = 1; index <= 8; index++) assert.equal(start(index % 2 ? "kill" : "term").stdout.trim(), "retained 0.2.0", `start ${index}`);
    assert.equal(attempt(), undefined);
  });
  check("two failed starts followed by one that answers confirm the generation for good", () => {
    const { start, attempt } = installation("recovers");
    start("fail"); start("fail");
    assert.equal(start("confirm").stdout.trim(), "retained 0.2.0");
    for (let index = 1; index <= 8; index++) assert.equal(start("fail").stdout.trim(), "retained 0.2.0", `start ${index} after confirmation`);
    assert.equal(attempt(), undefined);
  });
  check("failed starts with starts stopped from outside between them still count to three", () => {
    const { start } = installation("interleaved");
    start("fail"); start("kill"); start("fail"); start("term"); start("fail");
    assert.equal(start("fail").stdout.trim(), "initial");
  });
  check("a clean exit before the daemon answered neither counts nor resets the failures", () => {
    const { start } = installation("clean");
    start("fail"); start("fail"); start("zero");
    assert.equal(start("fail").stdout.trim(), "retained 0.2.0", "two failures and one more still run the new generation");
    assert.equal(start("fail").stdout.trim(), "initial", "a clean exit did not hide the failures");
  });
  check("a start refused because another process serves this home neither counts nor resets the failures", () => {
    const { start, attempt } = installation("refused");
    for (let index = 1; index <= 6; index++) {
      const refused = start("refused");
      assert.deepEqual([refused.stdout.trim(), refused.status], ["retained 0.2.0", 3], `refused start ${index} ends with an error`);
    }
    assert.equal(attempt(), undefined);
    start("fail"); start("fail"); start("refused");
    assert.equal(start("fail").stdout.trim(), "retained 0.2.0", "two failures and one more still run the new generation");
    assert.equal(start("fail").stdout.trim(), "initial", "a refused start did not hide the failures");
  });
  check("a service that answered confirms its own generation after another start has written over its record", () => {
    const { root, start, attempt } = installation("overwritten");
    start("fail"); start("fail");
    assert.equal(start("overwritten", { COTAL_DAEMON_NATIVE_SERVICE: "0" }).stdout.trim(), "retained 0.2.0");
    assert.deepEqual(readdirSync(executionStore(root)).filter(file => file.startsWith(".confirmed-")), [], "a daemon started by hand confirms nothing");
    assert.equal(start("overwritten").stdout.trim(), "retained 0.2.0");
    for (let index = 1; index <= 5; index++) assert.equal(start("fail").stdout.trim(), "retained 0.2.0", `start ${index} after it`);
    assert.equal(attempt(), undefined);
  });
  check("only the native service owner is counted", () => {
    const { start, attempt } = installation("others");
    for (let index = 1; index <= 6; index++) {
      assert.equal(start("fail", { COTAL_DAEMON_NATIVE_SERVICE: "0" }).stdout.trim(), "retained 0.2.0");
      assert.equal(start("fail", { COTAL_DAEMON_WORKER_UNIT: "cotal-daemon-worker-x.service" }).stdout.trim(), "retained 0.2.0");
      assert.equal(start("fail", {}, ["--version"]).stdout.trim(), "retained 0.2.0");
    }
    assert.equal(attempt(), undefined);
  });
  check("retiring keeps the selected generation and the one it replaced, and nothing else", () => {
    const { root, base, publish, generations } = installation("retire", 3);
    assert.equal(generations().length, 3);
    const removed = retireSupersededGenerations(root, () => {});
    assert.equal(removed.length, 1);
    assert.equal(generations().length, 2);
    publish(4);
    assert.equal(retireSupersededGenerations(root, () => {}).length, 1);
    assert.equal(generations().length, 2, "steady state is two generations, however many updates");
    assert.equal(existsSync(join(base, "prefix/lib/node_modules/cotal-ai/package.json")), true);
  });
  {
    const { root, base, home, generations } = installation("held", 4), store = executionStore(root), config = join(base, "config");
    const versionOf = (id: string): string => JSON.parse(readFileSync(join(store, id, "cotal-ai/package.json"), "utf8")).version;
    const named = (version: string): string => generations().find(id => versionOf(id) === version)!;
    const held = named("0.2.0"), idle = named("0.3.0"), configBefore = process.env.XDG_CONFIG_HOME, lines: string[] = [];
    // The agent is a process of its own. Its version's own code records it, as a Manager of that version does at a start.
    const agent = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", env: cleanEnv });
    try {
      const recorded = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        const [logicalEntry, loadedEntry, workspace, pid] = process.argv.slice(1);
        Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze({ logicalEntry, launchEntry: logicalEntry, loadedEntry }) });
        const { retainConnectorConfig, retainConnectorSeat } = await import(workspace);
        retainConnectorConfig();
        const seat = await retainConnectorSeat("manager", "agent");
        seat.launched(Number(pid));
        console.log(seat.active);
      `, join(root, "dist/cotal.js"), join(store, held, "cotal-ai/dist/cotal.js"), import.meta.resolve("@cotal-ai/workspace"), String(agent.pid)],
      { cwd: join(repo, "bin"), env: { ...cleanEnv, COTAL_HOME: home, XDG_CONFIG_HOME: config }, encoding: "utf8", timeout: 60_000 });
      assert.equal(recorded.stdout.trim(), "true", `the agent's start is recorded: ${recorded.stderr}`);
      process.env.XDG_CONFIG_HOME = config;
      const retire = (): string[] => { lines.length = 0; return retireSupersededGenerations(root, line => lines.push(line)); };
      check("a version whose agent still runs stays through the clean-up, which says so; one without an agent goes", () => {
        assert.deepEqual(retire(), [idle]);
        assert.equal(generations().includes(held), true);
        assert.deepEqual(lines.filter(line => line.startsWith("kept")), ["kept Cotal 0.2.0: a program started from it still runs, or its end could not be shown"]);
      });
      agent.kill("SIGKILL");
      await once(agent, "exit");
      const holders = join(config, "cotal/installs", readdirSync(join(config, "cotal/installs"))[0]!, "sets/0.2.0/holders"), broken = join(holders, "broken.json");
      check("a record that cannot be read counts as a running agent", () => {
        assert.equal(readdirSync(holders).length, 1, "the ended agent left its record");
        writeFileSync(broken, "{", { mode: 0o600 });
        assert.deepEqual(retire(), []);
        rmSync(broken);
      });
      check("the version goes at a later start of the service, once its agent has ended", () => {
        assert.deepEqual(retire(), [held]);
        assert.deepEqual(generations().map(versionOf).sort(), ["0.4.0", "0.5.0"]);
      });
    } finally {
      if (configBefore === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = configBefore;
      agent.kill("SIGKILL");
    }
  }
  {
    const { root, base, home, generations } = installation("manager", 4), store = executionStore(root), config = join(base, "config");
    const versionOf = (id: string): string => JSON.parse(readFileSync(join(store, id, "cotal-ai/package.json"), "utf8")).version;
    const running = generations().find(id => versionOf(id) === "0.2.0")!, configBefore = process.env.XDG_CONFIG_HOME;
    // A process that runs the version, as a Manager without agents does.
    const manager = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      const [logicalEntry, loadedEntry, workspace] = process.argv.slice(1);
      Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze({ logicalEntry, launchEntry: logicalEntry, loadedEntry }) });
      const { keepRunningVersion, retainConnectorConfig } = await import(workspace);
      retainConnectorConfig();
      await keepRunningVersion(line => console.log(line));
      console.log("recorded");
      process.on("SIGTERM", () => process.exit(0));
      setInterval(() => {}, 1000);
    `, join(root, "dist/cotal.js"), join(store, running, "cotal-ai/dist/cotal.js"), import.meta.resolve("@cotal-ai/workspace")],
    { cwd: join(repo, "bin"), env: { ...cleanEnv, COTAL_HOME: home, XDG_CONFIG_HOME: config }, stdio: ["ignore", "pipe", "inherit"], timeout: 120_000 });
    try {
      assert.equal(String((await once(manager.stdout!, "data"))[0]).trim(), "recorded");
      process.env.XDG_CONFIG_HOME = config;
      check("a version stays while a Manager runs it, also one that never started an agent", () => {
        assert.equal(retireSupersededGenerations(root, () => {}).length, 1);
        assert.deepEqual(generations().map(versionOf).sort(), ["0.2.0", "0.4.0", "0.5.0"]);
      });
      manager.kill("SIGTERM");
      await once(manager, "exit");
      check("the version goes once that Manager has ended, which takes its record along", () => {
        assert.deepEqual(readdirSync(join(config, "cotal/installs", readdirSync(join(config, "cotal/installs"))[0]!, "sets/0.2.0/holders")), []);
        assert.deepEqual(retireSupersededGenerations(root, () => {}), [running]);
      });
    } finally {
      if (configBefore === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = configBefore;
      manager.kill("SIGKILL");
    }
  }
  {
    // Two homes of one account share the installation. The clean-up here belongs to neither: its own settings folder is empty.
    const configBefore = process.env.XDG_CONFIG_HOME, lines: string[] = [], children: ChildProcess[] = [];
    process.env.XDG_CONFIG_HOME = join(scratch, "cleaner-config");
    const retire = (root: string): string[] => { lines.length = 0; return retireSupersededGenerations(root, line => lines.push(line)); };
    const runs = "kept Cotal 0.2.0: a program started from it still runs, or its end could not be shown";
    const linux = process.platform === "linux", bootNow = linux ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() : undefined;
    const earlierBoot = "00000000-0000-4000-8000-000000000000";
    /** An installation where 0.2.0 is a kept version that is neither the selected one nor the one before. */
    const shared = (name: string, more?: (directory: string) => void) => {
      const made = installation(name, 1, more), records = join(executionStore(made.root), ".running"), id = made.generations()[0]!;
      const replace = (): void => { for (const update of [2, 3, 4]) made.publish(update); };
      const versions = (): string[] => made.generations().map(entry => versionOf(made.root, entry)).sort();
      const names = (): string[] => existsSync(records) ? readdirSync(records) : [];
      const read = (): Record<string, unknown> => JSON.parse(readFileSync(join(records, names()[0]!), "utf8"));
      const write = (record: unknown): void => { mkdirSync(records, { recursive: true, mode: 0o700 }); writeFileSync(join(records, `${id}-${"1".repeat(32)}.json`), typeof record === "string" ? record : JSON.stringify(record), { mode: 0o600 }); };
      return { ...made, id, records, replace, versions, names, read, write };
    };
    const preload = (name: string, body: string): string => { const file = join(scratch, `${name}.mjs`); writeFileSync(file, body); return `--import=${file}`; };
    /** The start file tries again every minute. Here a minute takes a tenth of a second. */
    const quick = preload("quick-minute", "const real = globalThis.setInterval; globalThis.setInterval = (run, ms, ...rest) => real(run, ms === 60_000 ? 100 : ms, ...rest);");
    try {
      {
        const at = shared("other-home"), storeMode = statSync(executionStore(at.root)).mode;
        const delivery = at.run(secondHome(at.base), ["deliver"]);
        children.push(delivery);
        await printed(delivery, "stdout", "retained 0.2.0");
        at.replace();
        check("a version stays while a service of another Cotal home runs it, such as its delivery service, and the log says so", () => {
          assert.deepEqual(retire(at.root).length, 1);
          assert.deepEqual(at.versions(), ["0.2.0", "0.4.0", "0.5.0"]);
          assert.deepEqual(lines.filter(line => line.startsWith("kept")), [runs]);
          assert.deepEqual(readdirSync(join(executionStore(at.root), at.id, "cotal-ai/dist")).sort(), ["cotal-program.js", "cotal.js"]);
        });
        check("its record names a process and a computer and nothing else, and only this account can read it", () => {
          assert.equal(at.names().length, 1);
          assert.deepEqual(Object.keys(at.read()).sort(), linux ? ["boot", "host", "pid", "space", "start", "v"] : ["host", "pid", "v"]);
          assert.equal(at.read().pid, delivery.pid);
          assert.equal(statSync(at.records).mode & 0o777, 0o700);
          assert.equal(statSync(join(at.records, at.names()[0]!)).mode & 0o777, 0o600);
          assert.equal(statSync(executionStore(at.root)).mode, storeMode, "the store's own rights are as before");
        });
        await killed(delivery);
        check("the version goes after that service was killed, and so does the record it left", () => {
          assert.equal(at.names().length, 1, "a killed program leaves its record");
          assert.deepEqual(retire(at.root), [at.id]);
          assert.deepEqual(at.versions(), ["0.4.0", "0.5.0"]);
          assert.deepEqual(at.names(), []);
        });
        check("a command that ends by itself takes its record along", () => {
          assert.equal(at.start("zero", secondHome(at.base), ["ps"]).stdout.trim(), "retained 0.5.0");
          assert.deepEqual(at.names(), []);
        });
      }
      {
        const at = shared("other-agent");
        at.replace();
        const agent = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", env: cleanEnv });
        children.push(agent);
        const started = managerStart(at.root, at.id, secondHome(at.base), agent.pid);
        check("a version stays while an agent of another home runs, after its Manager ended and without a connector selection in that home", () => {
          assert.equal(started.stdout.trim(), "true", started.stderr);
          assert.equal(existsSync(join(at.base, "second/config/cotal/installs")), false, "that home has no connector selection");
          assert.equal(at.read().pid, agent.pid, "the record names the agent, not the Manager");
          assert.deepEqual(retire(at.root).length, 1);
          assert.deepEqual(at.versions(), ["0.2.0", "0.4.0", "0.5.0"]);
          assert.deepEqual(lines.filter(line => line.startsWith("kept")), [runs]);
        });
        await killed(agent);
        check("the version goes once that agent has ended", () => {
          assert.deepEqual(retire(at.root), [at.id]);
          assert.deepEqual(at.names(), []);
        });
      }
      {
        const at = shared("reserved");
        at.replace();
        const started = managerStart(at.root, at.id, secondHome(at.base));
        check("a Manager that ended before its agent had a process leaves the version protected until the computer starts again", () => {
          assert.equal(started.stdout.trim(), "true", started.stderr);
          assert.equal(at.read().pid, undefined);
          assert.equal(retire(at.root).includes(at.id), false);
          assert.deepEqual(lines.filter(line => line.startsWith("kept")), [runs]);
          const record = at.read();
          assert.equal(typeof record.boot, "string", "the reservation already knows this start of the computer");
          writeFileSync(join(at.records, at.names()[0]!), JSON.stringify({ ...record, boot: earlierBoot }));
          assert.deepEqual(retire(at.root), [at.id]);
        });
      }
      {
        const at = shared("unclear");
        at.replace();
        const here = { v: 1, host: hostname(), ...(linux ? { space: fs.readlinkSync("/proc/self/ns/pid") } : {}) };
        const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8", env: cleanEnv });
        const unclear: [string, unknown][] = [
          ["that can't be read", "{"],
          ["of another format", { ...here, v: 2, pid: Number(gone.stdout) }],
          ["of another computer", { ...here, host: "another-computer", boot: earlierBoot, pid: Number(gone.stdout), start: "1" }],
          ...(linux ? [["of a container with this computer's name", { ...here, space: "pid:[1]", boot: bootNow, pid: Number(gone.stdout), start: "1" }]] as [string, unknown][] : []),
        ];
        for (const [which, record] of unclear) check(`a record ${which} counts as a running program`, () => {
          at.write(record);
          assert.equal(retire(at.root).includes(at.id), false);
          assert.deepEqual(lines.filter(line => line.startsWith("kept")), [runs]);
          assert.equal(at.names().length, 1, "the record stays too");
        });
        check("a process id that another program has by now does not count", () => {
          at.write({ ...here, ...(bootNow ? { boot: bootNow } : {}), pid: process.pid, start: "1" });
          assert.deepEqual(retire(at.root), [at.id]);
          assert.deepEqual(at.names(), []);
        });
      }
      check("a version that does not record its programs stays, and the log says why", () => {
        const at = shared("older");
        at.replace();
        const file = join(executionStore(at.root), at.id, "cotal-ai/package.json"), { cotalRunningRecords: _, ...meta } = JSON.parse(readFileSync(file, "utf8"));
        writeFileSync(file, JSON.stringify(meta));
        assert.deepEqual(retire(at.root).length, 1);
        assert.deepEqual(at.versions(), ["0.2.0", "0.4.0", "0.5.0"]);
        assert.deepEqual(lines.filter(line => line.startsWith("kept")), ["kept Cotal 0.2.0: that version does not record which programs run from it, so their end can't be shown"]);
      });
      {
        // The package's own entry, with a command that prints its version and stays.
        const entry = (directory: string): void => {
          for (const file of ["cotal-program.js", "compile-cache.js", "startup-interrupt.js"]) {
            cpSync(join(repo, "bin/dist", file), join(directory, "dist", file));
            chmodSync(join(directory, "dist", file), 0o644);
          }
          writeFileSync(join(directory, "dist/run.js"), program);
          const workspace = join(directory, "node_modules/@cotal-ai/workspace");
          mkdirSync(workspace, { recursive: true });
          writeFileSync(join(workspace, "package.json"), JSON.stringify({ name: "@cotal-ai/workspace", version: "0.0.0", type: "module", exports: "./index.js" }));
          writeFileSync(join(workspace, "index.js"), "export const executionIdentity = () => undefined;\n");
        };
        const at = shared("older-start-file", entry), usual = at.run(secondHome(at.base), ["deliver"]);
        children.push(usual);
        await printed(usual, "stdout", "retained 0.2.0");
        const usually = at.names();
        await killed(usual);
        for (const name of at.names()) rmSync(join(at.records, name));
        // What a start file from before these records does with the version it selected.
        const older = spawn(process.execPath, ["--input-type=module", "-e", `
          const { pathToFileURL } = await import("node:url");
          Object.defineProperty(globalThis, Symbol.for("cotal.execution.started"), { value: true });
          await import(new URL("cotal-program.js", pathToFileURL(process.argv[1])).href);
        `, join(executionStore(at.root), at.id, "cotal-ai/dist/cotal.js"), "deliver"], { env: { ...cleanEnv, ...secondHome(at.base), TEST_OUTCOME: "stay" }, cwd: at.base, stdio: ["ignore", "pipe", "pipe"] });
        children.push(older);
        await printed(older, "stdout", "retained 0.2.0");
        at.replace();
        check("a version that an older start file loaded records itself, and one that recorded already does so once", () => {
          assert.equal(usually.length, 1);
          assert.equal(at.names().length, 1);
          assert.equal(at.read().pid, older.pid);
          assert.equal(retire(at.root).length, 1);
          assert.deepEqual(at.versions(), ["0.2.0", "0.4.0", "0.5.0"]);
          assert.deepEqual(lines.filter(line => line.startsWith("kept")), [runs]);
        });
        await killed(older);
        check("and it goes once that program has ended", () => { assert.deepEqual(retire(at.root), [at.id]); });
      }
      {
        const at = shared("left-in-use"), program = at.run(secondHome(at.base), ["deliver"]);
        children.push(program);
        await printed(program, "stdout", "retained 0.2.0");
        for (let index = 1; index <= 4; index++) at.start("fail");
        const marks = (): string[] => readdirSync(executionStore(at.root)).filter(name => name.startsWith(".left-"));
        check("a version that did not start here stays while a program of another home runs it, and is not selected again", () => {
          const descriptor = readFileSync(executionDescriptorPath(at.root), "utf8");
          assert.equal(selectExecutionProgram(at.root).root, at.root);
          assert.deepEqual(retire(at.root), []);
          assert.deepEqual(at.versions(), ["0.2.0"]);
          assert.deepEqual(lines, [runs]);
          assert.equal(marks().length, 1, "the mark stays");
          assert.equal(readFileSync(executionDescriptorPath(at.root), "utf8"), descriptor, "the selection's record stays");
          assert.equal(selectExecutionProgram(at.root).root, at.root);
        });
        await killed(program);
        check("its files go once that program has ended, and the mark stays", () => {
          assert.deepEqual(retire(at.root), []);
          assert.deepEqual(at.versions(), []);
          assert.deepEqual(lines, [`removed the files of the generation that did not start: ${at.id}`]);
          assert.equal(marks().length, 1);
          assert.equal(selectExecutionProgram(at.root).root, at.root);
        });
      }
      check("a program that records itself after the clean-up's mark and before its look keeps its folder in place", () => {
        const at = shared("crossing-mark"), moved: string[] = [], write = fs.writeFileSync, rename = fs.renameSync;
        let marks = 0;
        at.replace();
        fs.writeFileSync = ((path: string, ...rest: [string, object]) => {
          write(path, ...rest);
          // Cotal's lock writes to an open file, so this is not always a path.
          if (!String(path).endsWith(`going-${at.id}`)) return;
          marks++;
          at.write({ v: 1, host: hostname(), ...(linux ? { space: fs.readlinkSync("/proc/self/ns/pid"), boot: bootNow } : {}), pid: process.pid });
        }) as typeof fs.writeFileSync;
        fs.renameSync = ((from: string, to: string) => { rename(from, to); if (to.includes(".removing-")) moved.push(from); }) as typeof fs.renameSync;
        syncBuiltinESMExports();
        try { assert.equal(retire(at.root).length, 1); }
        finally { fs.writeFileSync = write; fs.renameSync = rename; syncBuiltinESMExports(); }
        assert.equal(marks, 1);
        assert.equal(moved.length, 1, "only the version that nothing runs from was moved");
        assert.equal(moved[0]!.endsWith(at.id), false);
        assert.deepEqual(at.versions(), ["0.2.0", "0.4.0", "0.5.0"]);
        assert.equal(at.names().some(name => name.startsWith("going-")), false, "the mark is taken back on every path");
      });
      check("a mark that a clean-up left behind stops no start and holds it up for a second at most", () => {
        const at = shared("left-mark"), counted = preload("count-waits", `
          import { writeSync } from "node:fs";
          const real = Atomics.wait; let total = 0;
          Atomics.wait = (...args) => { total += args[3]; return real(...args); };
          process.on("exit", () => writeSync(2, "waited " + total));`);
        const waited = (): number => {
          const result = at.start("zero", { ...secondHome(at.base), NODE_OPTIONS: counted }, ["ps"]);
          assert.equal(result.stdout.trim(), "retained 0.2.0", result.stderr);
          assert.equal(result.status, 0);
          return Number(/^waited (\d+)$/.exec(result.stderr)?.[1]);
        };
        assert.equal(waited(), 0, "without a mark nothing waits");
        const mark = join(at.records, `going-${at.id}`), tomorrow = new Date(Date.now() + 86_400_000);
        writeFileSync(mark, "", { mode: 0o600 });
        fs.utimesSync(mark, tomorrow, tomorrow);
        assert.equal(waited(), 1000, "a mark that always looks new holds a start up for one second");
        fs.utimesSync(mark, new Date(0), new Date(0));
        assert.equal(waited(), 0, "an old mark holds nothing up");
        at.replace();
        assert.equal(retire(at.root).includes(at.id), true);
        assert.deepEqual(at.names(), [], "the next clean-up takes the mark away");
      });
      check("a program that records itself while a paused clean-up moves the folder away gets it back", () => {
        const at = shared("crossing-clean-up"), moved: string[] = [], rename = fs.renameSync;
        at.replace();
        fs.renameSync = ((from: string, to: string) => {
          rename(from, to);
          if (!to.includes(".removing-")) return;
          moved.push(from);
          if (from.endsWith(at.id)) at.write({ v: 1, host: hostname(), ...(linux ? { space: fs.readlinkSync("/proc/self/ns/pid"), boot: bootNow } : {}), pid: process.pid });
        }) as typeof fs.renameSync;
        syncBuiltinESMExports();
        try { assert.equal(retire(at.root).includes(at.id), false); }
        finally { fs.renameSync = rename; syncBuiltinESMExports(); }
        assert.equal(moved.length, 2, "both unused versions were moved away first");
        assert.deepEqual(at.versions(), ["0.2.0", "0.4.0", "0.5.0"]);
        assert.deepEqual(readdirSync(executionStore(at.root)).filter(name => name.startsWith(".removing-")), []);
      });
      {
        // The start file writes its record and then looks for the folder: here the folder is moved away right after the record is written.
        const away = (back: boolean): string => preload(back ? "away-and-back" : "away", `
          import fs from "node:fs"; import { spawn } from "node:child_process"; import { syncBuiltinESMExports } from "node:module"; import { dirname, join } from "node:path";
          const real = fs.writeFileSync;
          fs.writeFileSync = (path, ...rest) => {
            real(path, ...rest);
            const at = /^(.*)[/][.]running[/]([a-f0-9]{32})-/.exec(String(path));
            if (!at || !fs.existsSync(join(at[1], at[2]))) return;
            const folder = join(at[1], at[2]), aside = join(at[1], ".removing-" + at[2]);
            fs.renameSync(folder, aside);
            if (${back}) spawn("/bin/sh", ["-c", 'sleep 0.3; mv "$0" "$1"', aside, folder], { detached: true, stdio: "ignore" }).unref();
          };
          syncBuiltinESMExports();`);
        check("a start whose folder is away for a moment waits for it", () => {
          const at = shared("crossing-start"), result = at.start("zero", { ...secondHome(at.base), NODE_OPTIONS: away(true) }, ["ps"]);
          assert.equal(result.stdout.trim(), "retained 0.2.0", result.stderr);
          assert.equal(result.stderr, "");
          assert.equal(result.status, 0);
        });
        check("a start whose folder does not come back loads nothing from it, says so and leaves no record", () => {
          const at = shared("crossing-start-gone"), result = at.start("zero", { ...secondHome(at.base), NODE_OPTIONS: away(false) }, ["ps"]);
          assert.equal(result.stdout, "");
          assert.equal(result.status, 1);
          assert.match(result.stderr, /reinstall with npm install -g cotal-ai@latest/);
          assert.deepEqual(at.names(), []);
        });
        const at = shared("cut-off-in-use"), program = at.run(secondHome(at.base), ["deliver"]);
        children.push(program);
        await printed(program, "stdout", "retained 0.2.0");
        check("what a clean-up that was cut off had moved away comes back when a program runs from it", () => {
          at.replace();
          renameSync(join(executionStore(at.root), at.id), join(executionStore(at.root), `.removing-${at.id}`));
          assert.equal(retire(at.root).includes(at.id), false);
          assert.deepEqual(at.versions(), ["0.2.0", "0.4.0", "0.5.0"]);
          assert.deepEqual(lines.filter(line => line.startsWith("kept")), [runs]);
        });
        await killed(program);
        check("what a clean-up that was cut off had moved away goes with the next one when nothing runs from it", () => {
          const at = shared("cut-off");
          at.replace();
          renameSync(join(executionStore(at.root), at.id), join(executionStore(at.root), `.removing-${at.id}`));
          assert.equal(retire(at.root).length, 1);
          assert.deepEqual(readdirSync(executionStore(at.root)).filter(name => name.startsWith(".removing-")), []);
          assert.deepEqual(at.versions(), ["0.4.0", "0.5.0"]);
        });
      }
      {
        const at = shared("no-record");
        // A file where the folder of the records belongs: every write fails.
        writeFileSync(at.records, "");
        check("a record that can't be written stops no start, and a short command says nothing about it", () => {
          const result = at.start("zero", secondHome(at.base), ["ps"]);
          assert.equal(result.stdout.trim(), "retained 0.2.0");
          assert.equal(result.stderr, "");
          assert.equal(result.status, 0);
        });
        const agentStart = managerStart(at.root, at.id, secondHome(at.base), process.pid);
        check("an agent's start goes on too, and its Manager says it", () => {
          assert.equal(agentStart.stdout.trim(), "true", agentStart.stderr);
          assert.match(agentStart.stderr, /^Cotal can't record that an agent uses this version, and tries again every minute\. Until then a clean-up of old versions can remove its files: /m);
        });
        const program = at.run({ ...secondHome(at.base), NODE_OPTIONS: quick }, ["deliver"]);
        children.push(program);
        let said = "";
        program.stderr!.on("data", chunk => { said += String(chunk); });
        await printed(program, "stderr", "can't record that this version is in use");
        await new Promise(resolve => setTimeout(resolve, 1000));
        rmSync(at.records);
        await printed(program, "stderr", "is now recorded as in use");
        await new Promise(resolve => setTimeout(resolve, 500));
        check("a program that keeps running tries again until its record stands, and says both once", () => {
          assert.deepEqual(said.trim().split("\n").map(line => line.replace(/: .*$/, ":")), ["Cotal can't record that this version is in use, and tries again every minute. Until then a clean-up of old versions can remove its files:", "This version of Cotal is now recorded as in use."]);
          assert.equal(at.names().length, 1);
          assert.deepEqual(Object.keys(at.read()).sort(), linux ? ["boot", "host", "pid", "space", "start", "v"] : ["boot", "host", "pid", "start", "v"], "by then it is complete on every system");
          at.replace();
          assert.equal(retire(at.root).includes(at.id), false);
          assert.deepEqual(at.versions(), ["0.2.0", "0.4.0", "0.5.0"]);
        });
        await killed(program);
        check("and the version goes after that", () => { assert.deepEqual(retire(at.root), [at.id]); });
      }
    } finally {
      if (configBefore === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = configBefore;
      for (const child of children) await killed(child);
    }
  }
  check("marks go with their generation: none outlives the generation it names", () => {
    const { root, start, publish, generations } = installation("marks", 1);
    start("confirm");
    publish(2); start("confirm");
    publish(3); start("confirm");
    const marks = () => readdirSync(executionStore(root)).filter(name => /^\.(?:confirmed|left)-/.test(name));
    assert.equal(marks().length, 3, "one confirmed mark per generation that answered");
    retireSupersededGenerations(root, () => {});
    assert.equal(generations().length, 2);
    assert.equal(marks().length, 2, "the mark of the removed generation is gone with it");
    for (const name of marks()) assert.equal(generations().includes(/-([a-f0-9]{32})\.json$/.exec(name)![1]!), true, `${name} names a generation that exists`);
  });
  check("after the first update's fallback the descriptor stays: the installed tree runs, a published bootstrap needs its descriptor", () => {
    const { root, base, start, generations } = installation("keeps-descriptor");
    for (let index = 1; index <= 4; index++) start("fail");
    assert.equal(retireSupersededExecutionDescriptor(root), false, "the per-start retirement of a superseded descriptor leaves a descriptor whose generation was left");
    assert.equal(existsSync(executionDescriptorPath(root)), true);
    assert.equal(selectExecutionProgram(root).root, root);
    assert.equal(start("fail").stdout.trim(), "initial", "the next start still runs the installed tree and does not refuse");
    retireSupersededGenerations(root, () => {});
    assert.equal(generations().length, 0, "the failed generation's files go");
    assert.equal(existsSync(executionDescriptorPath(root)), true, "the descriptor and the mark stay");
    assert.equal(selectExecutionProgram(root).root, root);
    for (let index = 1; index <= 3; index++) assert.equal(start("fail").stdout.trim(), "initial", `start ${index} after retirement`);
    assert.equal(readdirSync(executionStore(root)).filter(entry => entry.startsWith(".left-")).length, 1);
    void base;
  });
  check("retiring a generation the guard left selects what it fell back to and removes the failed one", () => {
    const { root, start, generations } = installation("retire-left", 2);
    for (let index = 1; index <= 4; index++) start("fail");
    assert.equal(generations().length, 2);
    retireSupersededGenerations(root, () => {});
    assert.equal(generations().length, 1, "only the generation it fell back to is kept");
    assert.equal(readdirSync(executionStore(root)).some(entry => entry.startsWith(".start-")), false, "the failed generation's start record goes with it");
    assert.equal(selectExecutionProgram(root).retained, true);
    assert.equal(start("fail").stdout.trim(), "retained 0.2.0");
    assert.equal(readdirSync(executionStore(root)).some(entry => entry.startsWith(".left-")), false, "the mark goes with the generation");
  });
  check("retiring keeps what an unfinished update transaction still needs", () => {
    const { root, generations } = installation("retire-busy", 3);
    const selected = JSON.parse(readFileSync(executionDescriptorPath(root), "utf8"));
    const source = join(scratch, "retire-busy-pending", "cotal-ai");
    packageAt(source, "0.9.0", program);
    const pending = retainExecutionGeneration(root, source);
    journalExecutionTransaction(root, pending);
    assert.equal(generations().length, 4);
    const removed = retireSupersededGenerations(root, () => {});
    assert.equal(removed.length, 1, "only the generation nothing refers to goes");
    for (const id of [selected.generation.id, selected.previous.id, pending.id]) assert.equal(generations().includes(id), true, `${id} is kept`);
    assert.equal(removed.includes(selected.generation.id) || removed.includes(selected.previous.id) || removed.includes(pending.id), false);
  });
  check("the fallback record has exactly this shape, whatever the record held before", () => {
    const { home, start, attempt } = installation("shape");
    writeFileSync(join(home, "update-attempt.json"), "{not json");
    for (let index = 1; index <= 4; index++) start("fail");
    const recorded = attempt();
    assert.deepEqual(Object.keys(recorded).sort(), ["failures", "fallback", "next", "result", "version"], "an unreadable record is replaced, and only the existing keys plus fallback are written");
    assert.deepEqual(Object.keys(recorded.fallback).sort(), ["at", "reason", "to", "version"]);
    assert.equal(readdirSync(home).some(name => name.includes(".tmp")), false, "the write goes through a rename and leaves no temporary file");
  });
  check("the updater's own writers keep the fallback fact, and a newer installed release drops it", () => {
    const { home, start, attempt } = installation("writers");
    for (let index = 1; index <= 4; index++) start("fail");
    const fallback = attempt().fallback;
    const run = (code: string) => {
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...cleanEnv, COTAL_HOME: home, COTAL_AUTO_UPDATE: "1" }, cwd: repo, encoding: "utf8", timeout: 30_000 });
      assert.equal(result.status, 0, result.stderr);
    };
    const workspace = JSON.stringify(new URL("../../packages/workspace/dist/index.js", import.meta.url).href);
    run(`const w = await import(${workspace}); w.recordUpdateReplacement("0.2.0"); w.recordUpdateDeferral("0.2.0", "waiting for agents"); w.recordUpdateReleaseHold("0.2.0", 1); w.recordUpdateCompletion("0.2.0", "update failed", false);`);
    assert.deepEqual(attempt().fallback, fallback, "no updater write drops the fact while the failed release is the newest");
    run(`const w = await import(${workspace}); w.recordUpdateCompletion("0.1.5", "updated to 0.1.5", true);`);
    assert.deepEqual(attempt().fallback, fallback, "installing something older than the failed release does not clear it");
    run(`const w = await import(${workspace}); w.recordUpdateCompletion("0.3.0", "updated to 0.3.0", true);`);
    assert.equal(attempt().fallback, undefined, "a release newer than the one that did not start clears it");
    assert.equal(attempt().result, "updated to 0.3.0");
  });
  check("a manual update of a release that failed here says so before it installs; the automatic update says nothing", () => {
    const { home, start } = installation("notice");
    for (let index = 1; index <= 4; index++) start("fail");
    const workspace = JSON.stringify(new URL("../../packages/workspace/dist/index.js", import.meta.url).href);
    const cli = JSON.stringify(new URL("../../implementations/cli/dist/commands/update-fallback-notice.js", import.meta.url).href);
    const lines = (auto: string) => {
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", `const { reportEarlierFallback } = await import(${cli}); const out = []; reportEarlierFallback(process.argv[1], { env: process.env, out: line => out.push(line) }); console.log(JSON.stringify(out));`, "0.2.0"],
        { env: { ...cleanEnv, COTAL_HOME: home, ...(auto ? { COTAL_AUTO_UPDATE: "1" } : {}) }, cwd: repo, encoding: "utf8", timeout: 30_000 });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout) as string[];
    };
    void workspace;
    assert.deepEqual(lines(""), ["Cotal 0.2.0 did not start on this computer before (3 starts in a row ended with an error before the daemon answered). Installing it again; if it still cannot start, Cotal goes back to 0.1.0 again."]);
    assert.deepEqual(lines("auto"), []);
    const other = spawnSync(process.execPath, ["--input-type=module", "-e", `const { reportEarlierFallback } = await import(${cli}); const out = []; reportEarlierFallback("0.3.0", { env: process.env, out: line => out.push(line) }); console.log(JSON.stringify(out));`], { env: { ...cleanEnv, COTAL_HOME: home }, cwd: repo, encoding: "utf8" });
    assert.deepEqual(JSON.parse(other.stdout), [], "a different version gets no notice");
  });
  check("a generation that one daemon home confirmed is never left because another home's owner fails", () => {
    const { base, start, attempt, root } = installation("homes-confirmed");
    const a = ["daemon", "serve", "--daemon-home", join(base, "home-a")], b = ["daemon", "serve", "--daemon-home", join(base, "home-b")];
    assert.equal(start("confirm", {}, a).stdout.trim(), "retained 0.2.0");
    for (let index = 1; index <= 6; index++) assert.equal(start("fail", {}, b).stdout.trim(), "retained 0.2.0", `home B start ${index}`);
    assert.equal(attempt(), undefined, "the release itself starts, so nothing is recorded as a failed update");
    assert.equal(selectExecutionProgram(root).retained, true);
  });
  check("a generation nobody confirmed is left for the installation when one home fails three times", () => {
    const { base, start, attempt } = installation("homes-unconfirmed");
    const a = ["daemon", "serve", "--daemon-home", join(base, "home-a")], b = ["daemon", "serve", "--daemon-home", join(base, "home-b")];
    start("fail", {}, a);
    for (let index = 1; index <= 3; index++) assert.equal(start("fail", {}, b).stdout.trim(), "retained 0.2.0");
    assert.equal(start("fail", {}, b).stdout.trim(), "initial");
    assert.match(attempt().result, /went back to 0\.1\.0/);
    assert.equal(start("fail", {}, a).stdout.trim(), "initial", "home A selects the installation's fallback too");
  });
  check("counting is per daemon home: failures in two homes do not add up", () => {
    const { base, start, attempt } = installation("homes-separate");
    const a = ["daemon", "serve", "--daemon-home", join(base, "home-a")], b = ["daemon", "serve", "--daemon-home", join(base, "home-b")];
    start("fail", {}, a); start("fail", {}, a); start("fail", {}, b); start("fail", {}, b);
    assert.equal(attempt(), undefined, "two failures in each home is not three in any");
  });
  check("the guard writes only records under the generation store and the attempt record", () => {
    const { root, start } = installation("store");
    start("fail");
    assert.ok(readdirSync(executionStore(root)).some(name => /^\.start-[a-f0-9]{64}\.json$/.test(name)));
  });
  console.log(`execution start guard: ${checks} checks passed`);
} finally { rmSync(scratch, { recursive: true, force: true }); }
