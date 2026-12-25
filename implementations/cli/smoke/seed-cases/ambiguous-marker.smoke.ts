import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { BIN, HOST_ENV, boot, bootArgs, cotal, join, check, chmodSync, delimiter, freshCfg, mkdirSync, seedDir, writeJson, listNames, track, finishScenario, spawn, existsSync, readdirSync, readFileSync, readJson, rmSync, statSync, writeFileSync } from "./harness.js";
import { acquireReconcileLock, seedChildStatus, clearChildMarker } from "../../src/seed/lock.js";
import { processStartToken } from "@cotal-ai/workspace";
import { randomBytes } from "node:crypto";
import { renameSync } from "node:fs";

const previousConfig = process.env.XDG_CONFIG_HOME;
try {
  const cfg = track(freshCfg());
  listNames(cfg);
  process.env.XDG_CONFIG_HOME = cfg;
  const nonce = randomBytes(12).toString("hex");
  const marker = join(seedDir(cfg), "reconcile.child.json");
  const pending = (extra = {}) => {
    writeJson(join(seedDir(cfg), "reconcile.cursor.json"), { nonce, package: "hermes", phase: "add" });
    writeJson(marker, { state: "pending", parentPid: 2147483646, nonce, ts: 1, ...extra });
  };
  for (const args of [["ext", "seed", "--repair"], ["update"], bootArgs]) {
    pending();
    const result = cotal(cfg, args);
    check(`released marker: ${args.join(" ")} recovers`, result.status === 0 && /cleared an interrupted connector seed child marker/.test(result.stderr), result);
    check("stale marker removed", !existsSync(marker));
  }
  pending({ parentPid: process.pid });
  const reused = boot(cfg);
  check("live reused PID without matching lock is not the parent", reused.status === 0 && !existsSync(marker), reused);

  const lock = acquireReconcileLock();
  try {
    writeJson(marker, { state: "pending", parentPid: process.pid, nonce: lock.nonce, ts: Date.now() });
    check("pending under matching active lock blocks", seedChildStatus().kind === "live");
    clearChildMarker();
  } finally { lock.release(); }

  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    pending();
    writeJson(marker, { state: "live", parentPid: 2147483646, nonce, ts: 1, childPid: child.pid, childStart: processStartToken(child.pid!) });
    const live = cotal(cfg, ["ext", "seed", "--repair"]);
    check("live child with dead parent blocks", live.status !== 0 && /still installing/.test(live.stderr) && existsSync(marker), live);
    const remove = cotal(cfg, ["ext", "remove", "@cotal-ai/web"], { COTAL_SKIP_CONNECTOR_SEED: "1" });
    check("ext remove refuses the live child under the prefix writer lock",
      remove.status !== 0 && /still installing/.test(remove.stderr) && existsSync(marker), remove);
  } finally {
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill();
    await exited;
  }
  const ended = cotal(cfg, ["ext", "seed", "--repair"]);
  check("recovery proceeds after live child exits", ended.status === 0, ended);
  pending({ ts: Date.now() });
  const started = Date.now();
  check("recent pending marker waits through publication grace", seedChildStatus().kind === "stale" && Date.now() - started >= 9900);
  writeJson(marker, { state: "unknown" });
  const corrupt = boot(cfg);
  check("unprovable marker still refuses", corrupt.status !== 0 && /mid-flight/.test(corrupt.stderr), corrupt);
  const skip = { COTAL_SKIP_CONNECTOR_SEED: "1" };
  const ambiguousRemove = cotal(cfg, ["ext", "remove", "@cotal-ai/web"], skip);
  check("ext remove with seed skipped still refuses ambiguous child custody",
    ambiguousRemove.status === 1 && /mid-flight/.test(ambiguousRemove.stderr) && existsSync(marker), ambiguousRemove);
  rmSync(marker);
  const cursor = join(seedDir(cfg), "reconcile.cursor.json");
  const recovery = join(seedDir(cfg), "reconcile.recovery.json");
  const savedCursor = readFileSync(cursor, "utf8");
  const interruptedRemove = cotal(cfg, ["ext", "remove", "@cotal-ai/connector-codex"], skip);
  check("ext remove with seed skipped keeps main's removal behavior with a stopped interruption",
    interruptedRemove.status === 0 && interruptedRemove.stdout.includes("removed @cotal-ai/connector-codex") && readFileSync(cursor, "utf8") === savedCursor, interruptedRemove);
  rmSync(cursor);
  writeJson(recovery, { repairAllSeeded: true });
  const savedRecovery = readFileSync(recovery, "utf8");
  const recoveryRemove = cotal(cfg, ["ext", "remove", "@cotal-ai/pi"], skip);
  check("ext remove with seed skipped keeps main's removal behavior with a recovery journal",
    recoveryRemove.status === 0 && recoveryRemove.stdout.includes("removed @cotal-ai/pi") && readFileSync(recovery, "utf8") === savedRecovery, recoveryRemove);

  // One set per run: a signal once the npm install is announced stops it, and the connectors stay as they were.
  if (process.platform !== "win32") for (const args of [["ext", "seed"], ["ext", "seed", "--repair"]]) {
    const cfg = track(freshCfg());
    const invocation = args.join(" ");
    const command = spawn(process.execPath, [BIN, ...args], {
      env: { ...HOST_ENV, XDG_CONFIG_HOME: cfg, COTAL_ALLOW_CHECKOUT_SEED: "1", DO_NOT_TRACK: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "", signalled = false;
    command.stdout.on("data", chunk => { stdout += chunk; });
    command.stderr.on("data", chunk => {
      stderr += chunk;
      if (!signalled && stderr.includes("built-ins with npm")) signalled = command.kill("SIGTERM");
    });
    const status = await new Promise<number | null>((resolve, reject) => {
      command.once("error", reject);
      command.once("close", resolve);
    });
    check(`SIGTERM to ${invocation} once it starts npm exits 143 and installs nothing`, signalled && status === 143 &&
      stderr.includes("Reconciling built-in claude@") && !existsSync(join(cfg, "cotal", "extensions")) &&
      readdirSync(join(cfg, "cotal")).every((name) => !name.startsWith(".extensions.stage-")) &&
      stderr.includes(`Connector seed interrupted. Run \`cotal ${invocation}\` to finish seeding.`) &&
      !stdout.includes("connectors reconciled") && !existsSync(join(seedDir(cfg), "stamp.json")), { status, stdout, stderr });
    const retry = cotal(cfg, args);
    check(`retry completes a cancelled ${invocation}`, retry.status === 0 && retry.stderr.includes("Reconciling built-in opencode@") &&
      retry.stdout.includes("connectors reconciled"), retry);
  }

  // The same seed ahead of another command: the entry's own notice ends the process, so it has to wait until npm is stopped.
  if (process.platform !== "win32") {
    const cfg = track(freshCfg());
    const command = spawn(process.execPath, [BIN, ...bootArgs], {
      env: { ...HOST_ENV, XDG_CONFIG_HOME: cfg, COTAL_ALLOW_CHECKOUT_SEED: "1", DO_NOT_TRACK: "1" }, stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "", signalled = false;
    command.stderr.on("data", chunk => {
      stderr += chunk;
      if (!signalled && stderr.includes("built-ins with npm")) signalled = command.kill("SIGINT");
    });
    const status = await new Promise<number | null>((resolve, reject) => { command.once("error", reject); command.once("close", resolve); });
    check("SIGINT to a command that seeds first exits 130, says what was interrupted and leaves nothing behind", signalled && status === 130 &&
      stderr.includes("the install of Cotal's connectors was interrupted\n") && stderr.includes("Interrupted before the command began, so it did nothing. Run it again.") &&
      readdirSync(join(cfg, "cotal")).every((name) => !name.startsWith(".extensions")) && !existsSync(join(seedDir(cfg), "reconcile.cursor.json")), { status, stderr });
    // `up` seeds within its start and handles signals itself: it stops a stack it has started, so the seed must not exit for it.
    const start = track(freshCfg());
    const program = `process.argv[1] = ${JSON.stringify(BIN)};
      process.on("SIGINT", () => console.log("the start heard the signal" + (existsSync(${JSON.stringify(join(start, "cotal", ".extensions.lock.npm-child"))}) ? " with npm running" : "")));
      const { existsSync } = await import("node:fs");
      const { deferSeedToLaunch, seedBeforeLaunch } = await import(${JSON.stringify(new URL("../../src/seed/launch.ts", import.meta.url).href)});
      deferSeedToLaunch();
      try { await seedBeforeLaunch(); console.log("seeded"); } catch (error) { console.log("caught: " + error.message); }`;
    const launch = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", program], {
      env: { ...HOST_ENV, XDG_CONFIG_HOME: start, COTAL_ALLOW_CHECKOUT_SEED: "1" }, stdio: ["ignore", "pipe", "pipe"],
    });
    let said = "", log = "", asked = false;
    launch.stdout.on("data", chunk => { said += chunk; });
    launch.stderr.on("data", chunk => {
      log += chunk;
      if (!asked && log.includes("built-ins with npm")) asked = launch.kill("SIGINT");
    });
    const ended = await new Promise<number | null>((resolve, reject) => { launch.once("error", reject); launch.once("close", resolve); });
    check("SIGINT during the seed of a start is left to the start, which gets an error and no recovery to run", asked && ended === 0 &&
      said.split("the start heard the signal\n").length === 2 && /caught: .*was interrupted/.test(said) && !existsSync(join(seedDir(start), "reconcile.cursor.json")) &&
      readdirSync(join(start, "cotal")).every((name) => !name.startsWith(".extensions")), { ended, said, log });
    const again = boot(cfg);
    check("the same command run again seeds and succeeds", again.status === 0 && existsSync(join(seedDir(cfg), "stamp.json")), again);
  }

  if (process.platform === "linux") for (const signal of ["SIGKILL", "SIGTERM"] as const) {
    const cfg = track(freshCfg());
    const npmMarker = join(cfg, "cotal", ".extensions.lock.npm-child");
    const command = spawn(process.execPath, [BIN, "ext", "seed", "--force"], {
      env: { ...HOST_ENV, XDG_CONFIG_HOME: cfg, COTAL_ALLOW_CHECKOUT_SEED: "1" }, stdio: ["ignore", "ignore", "pipe"],
    });
    let output = "";
    command.stderr?.on("data", chunk => { output += chunk; });
    const closed = new Promise<number | null>((resolve, reject) => {
      command.once("error", reject);
      command.once("close", resolve);
    });
    const read = (path: string) => {
      try { return readFileSync(path, "utf8"); }
      catch (error) { if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return ""; throw error; }
    };
    let npmPid: number | undefined;
    try {
      for (let deadline = Date.now() + 60_000; Date.now() < deadline && command.exitCode === null && command.signalCode === null; await sleep(5)) {
        const row = JSON.parse(read(npmMarker) || "null");
        if (row?.phase !== "live" || row.owner !== command.pid) continue;
        if (!/npm.*install|\0install\0/.test(read(`/proc/${row.pid}/cmdline`))) continue;
        process.kill(row.pid, signal);
        npmPid = row.pid;
        break;
      }
      assert.ok(npmPid, `seed did not start its real npm child: ${output}`);
      check(`${signal}: interrupted seed fails without asking to remove a marker`, await closed === 1 && !/remove the marker/.test(output), output);
      assert.throws(() => process.kill(npmPid!, 0), { code: "ESRCH" });
      check(`${signal}: dead direct npm group leaves no marker`, !existsSync(npmMarker));
      const repaired = cotal(cfg, ["ext", "seed", "--repair"]);
      check(`${signal}: repair succeeds without manual marker removal`, repaired.status === 0, repaired);
    } finally {
      if (command.exitCode === null && command.signalCode === null) command.kill("SIGTERM");
      await closed;
    }
  }

  // npm ends at the signal, but something it started ignores it and lives on. A plain "run it again" would send the person into a refusal.
  if (process.platform === "linux") {
    const cfg = track(freshCfg()), stub = join(cfg, "npm-stub"), survivor = join(stub, "survivor");
    mkdirSync(stub);
    writeFileSync(join(stub, "npm"), `#!/bin/sh
case "$*" in *install*) (trap "" INT TERM; exec sleep 300) >/dev/null 2>&1 & echo $! > '${survivor}'; sleep 300;; esac
echo 11.0.0
`);
    chmodSync(join(stub, "npm"), 0o755);
    const env = { ...HOST_ENV, PATH: `${stub}${delimiter}${HOST_ENV.PATH}`, XDG_CONFIG_HOME: cfg, COTAL_ALLOW_CHECKOUT_SEED: "1" };
    const command = spawn(process.execPath, [BIN, ...bootArgs], { env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    command.stderr.on("data", chunk => { stderr += chunk; });
    const ended = new Promise<number | null>((resolve, reject) => { command.once("error", reject); command.once("close", resolve); });
    let pid = 0;
    try {
      for (const deadline = Date.now() + 60_000; pid === 0 && Date.now() < deadline && command.exitCode === null; await sleep(20))
        if (existsSync(survivor)) pid = Number(readFileSync(survivor, "utf8"));
      assert.ok(pid > 0, `the seed did not start npm: ${stderr}`);
      command.kill("SIGINT");
      const status = await ended, held = /! (extension npm mutation has a running process group \(\d+\)\. Retry once it exits\.)/.exec(stderr)?.[1];
      const next = boot(cfg);
      check("SIGINT while a process of npm lives on says what the next command refuses with", status === 130 && held !== undefined && next.status === 1 && next.stderr.includes(held), { status, stderr, next });
    } finally { if (pid > 0) process.kill(pid, "SIGKILL"); }
    const after = boot(cfg);
    check("once that process is gone the next command seeds", after.status === 0 && existsSync(join(seedDir(cfg), "stamp.json")), after);
  }

  // The seed waits for its verifier without handling events, so a signal to the seed alone is seen only once that ends.
  if (process.platform === "linux") {
    const cfg = track(freshCfg());
    const live = join(cfg, "cotal", "extensions"), cursor = join(seedDir(cfg), "reconcile.cursor.json");
    // Neither the package's metadata nor its entry file, so only a refresh notices that it is missing.
    const plugin = join(live, "node_modules", "@cotal-ai", "connector-opencode", "dist", "plugin", "index.js");
    check("control: the first seed installs the opencode plugin", listNames(cfg).includes("opencode") && existsSync(plugin));
    const forceUntilVerifier = async (signal: "SIGTERM" | "SIGKILL"): Promise<{ status: number | null; output: string }> => {
      const command = spawn(process.execPath, [BIN, "ext", "seed", "--force"], {
        env: { ...HOST_ENV, XDG_CONFIG_HOME: cfg, COTAL_ALLOW_CHECKOUT_SEED: "1" }, stdio: ["ignore", "ignore", "pipe"],
      });
      let output = "", sent = false;
      command.stderr.on("data", chunk => { output += chunk; });
      const closed = new Promise<number | null>((resolve, reject) => { command.once("error", reject); command.once("exit", resolve); });
      const read = (path: string) => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
      for (const deadline = Date.now() + 120_000; !sent && Date.now() < deadline && command.exitCode === null; await sleep(5))
        for (const pid of read(`/proc/${command.pid}/task/${command.pid}/children`).trim().split(" "))
          if (!sent && read(`/proc/${pid}/cmdline`).includes("\0__stage-verify\0")) sent = command.kill(signal);
      assert.ok(sent, `the seed started no verifier: ${output}`);
      return { status: await closed, output };
    };
    const before = statSync(live).ino;
    const stopped = await forceUntilVerifier("SIGTERM");
    check("SIGTERM to the seed alone during the check exits 143 and leaves the installed connectors in place",
      stopped.status === 143 && statSync(live).ino === before && readdirSync(join(cfg, "cotal")).every((name) => !name.startsWith(".extensions")) &&
        stopped.output.includes("Run `cotal ext seed --force` to finish seeding."), stopped);
    rmSync(plugin);
    await forceUntilVerifier("SIGKILL");
    check("SIGKILL during the check leaves a cursor for the whole set", readJson(cursor).packages?.length === 7, readJson(cursor));
    const refused = boot(cfg);
    check("the next command says how many connectors that seed was installing", refused.status !== 0 && refused.stderr.includes("(7 connectors, phase add;"), refused);
    // A repair that ends at its first payload still owes the whole set.
    const store = join(seedDir(cfg), "store"), payloads = join(store, readdirSync(store)[0]!);
    renameSync(payloads, `${payloads}.aside`);
    writeFileSync(payloads, "");
    const blocked = cotal(cfg, ["ext", "seed", "--repair"]);
    rmSync(payloads);
    renameSync(`${payloads}.aside`, payloads);
    check("a repair that ends at its first connector keeps the whole set in the cursor", blocked.status === 1 && !blocked.stderr.includes("Reconciling built-in opencode@") && readJson(cursor).packages?.length === 7, { blocked, cursor: readJson(cursor) });
    const refreshes = (run: { stderr: string }) => run.stderr.split("Reconciling built-in ").length - 1;
    const repaired = cotal(cfg, ["ext", "seed", "--repair"]);
    check("repair refreshes every connector of that set, not only the first", repaired.status === 0 && refreshes(repaired) === 7 && existsSync(plugin) && !existsSync(cursor), repaired);
    for (const packages of [[], ["claude"], ["opencode", "opencode"]]) {
      rmSync(plugin, { force: true });
      writeJson(cursor, { nonce: "old", package: "opencode", packages, phase: "add" });
      const checked = cotal(cfg, ["ext", "seed", "--repair"]);
      check(`a set cursor that contradicts itself (${JSON.stringify(packages)}) is repaired as a damaged one`, checked.stderr.includes("quarantined a corrupt seed cursor") && checked.status === 0 && existsSync(plugin) && !existsSync(cursor), checked);
    }
  }
} finally {
  if (previousConfig === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousConfig;
  finishScenario();
}
