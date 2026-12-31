import "@cotal-ai/smoke-kit";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retainExecutionGeneration } from "../execution-store.js";
import { completeExecutionTransaction, journalExecutionTransaction, publishExecutionTransaction } from "../execution-transaction.js";
import { retireSupersededGenerations } from "../execution-retire.js";
import { retireSupersededExecutionDescriptor } from "../execution-transaction.js";
import { executionDescriptorPath, executionStore, selectExecutionProgram } from "../cotal.js";

process.umask(0o022);
if (process.platform !== "linux" && process.platform !== "darwin") {
  console.log("execution start guard: retained generations exist on Linux and macOS only");
  process.exit(0);
}
const repo = join(import.meta.dirname, "../..");
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
const { engines } = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8"));
const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "execution-start-guard-")));
let checks = 0;
const check = (label: string, run: () => void): void => { run(); checks++; console.log(`✓ ${label}`); };

/** What the retained program does at a start: exit with an error, exit cleanly, answer, or be stopped from outside. */
type Outcome = "fail" | "zero" | "confirm" | "kill" | "term";
const program = [
  "import { readFileSync, writeSync } from 'node:fs';",
  "import { confirmExecutionStart } from './cotal.js';",
  "const outcome = process.env.TEST_OUTCOME;",
  "if (outcome === 'confirm') confirmExecutionStart(process.env.TEST_INSTALLED);",
  "const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;",
  "writeSync(1, 'retained ' + version + '\\n');",
  "if (outcome === 'kill') process.kill(process.pid, 'SIGKILL');",
  "else if (outcome === 'term') process.kill(process.pid, 'SIGTERM');",
  "else process.exit(outcome === 'zero' ? 0 : 3);",
].join("\n");

function packageAt(directory: string, version: string, body: string): void {
  mkdirSync(join(directory, "dist"), { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "cotal-ai", version, type: "module", bin: { cotal: "./dist/cotal.js" }, engines }));
  cpSync(join(repo, "bin/dist/cotal.js"), join(directory, "dist/cotal.js"));
  chmodSync(join(directory, "dist/cotal.js"), 0o644);
  writeFileSync(join(directory, "dist/cotal-program.js"), body);
}

/** An installation at 0.1.0 after `updates` retained updates, each published the way the updater does it. The
 *  retained program of version 0.N.0 prints its version and behaves as the test's outcome says. */
function installation(name: string, updates = 1) {
  const base = join(scratch, name), root = join(base, "prefix/lib/node_modules/cotal-ai"), home = join(base, "home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  packageAt(root, "0.1.0", "console.log('initial'); process.exit(0);");
  const publish = (update: number): void => {
    const source = join(base, `source-${update}`, "cotal-ai");
    packageAt(source, `0.${update + 1}.0`, program);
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
  const attempt = () => existsSync(join(home, "update-attempt.json")) ? JSON.parse(readFileSync(join(home, "update-attempt.json"), "utf8")) : undefined;
  const generations = () => readdirSync(executionStore(root)).filter(entry => /^[a-f0-9]{32}$/.test(entry));
  return { root, home, base, start, attempt, publish, generations };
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
        assert.deepEqual(lines.filter(line => line.startsWith("kept")), ["kept Cotal 0.2.0: a Manager or an agent started under it still runs, or its end could not be shown"]);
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
