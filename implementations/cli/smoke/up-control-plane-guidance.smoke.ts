/** Exercise the retained launcher through the built, shipped CLI on owned loopback brokers. */
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { canonicalLocalProcessPath, MANAGER_PIDFILE, probeLiveness } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox, SMOKE_BROKER_TOKEN } from "@cotal-ai/smoke-kit";

import { lastLoggedLine } from "../src/lib/private-log.js";

const suite = createSuite();
const cli = resolve(import.meta.dirname, "../../../bin/dist/cotal.js");
const sandbox = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}control-plane-guidance-`));
const home = join(sandbox, "home");
const xdg = join(home, "xdg");
const inherited = { ...process.env };
for (const key of Object.keys(inherited)) if (key.startsWith("COTAL_")) delete inherited[key];
const env = { ...inherited, HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: xdg, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY: "off" };
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
let cleaned = true;

try {
  const log = join(sandbox, "boot.log");
  writeFileSync(log, "✗ an older manager failed\n", { mode: 0o600 });
  const info = lstatSync(log), started = { offset: info.size, dev: info.dev, ino: info.ino };
  suite.check("a manager's startup quote excludes earlier boot errors", lastLoggedLine(log, started.offset, started) === undefined);
  const reason = "✗ delivery and manager must use the same version; next: restart delivery";
  appendFileSync(log, `2026-11-09T00:00:00.000Z ${reason}\n`);
  suite.check("a manager's startup quote carries its new error and recovery step",
    lastLoggedLine(log, started.offset, started) === `2026-11-09T00:00:00.000Z ${reason}`);
  appendFileSync(log, "console: http://localhost/?token=must-not-quote\n");
  suite.check("a manager's startup quote never copies a console credential line", lastLoggedLine(log, started.offset, started) === undefined);
  appendFileSync(log, `\u001b[31m${reason}\u001b[0m\n`);
  suite.check("a colored error is recognized before terminal sanitization", lastLoggedLine(log, started.offset, started)?.includes("restart delivery") === true);
  if (process.platform !== "win32") {
    chmodSync(log, 0o644);
    suite.check("a manager's startup quote refuses a nonprivate log", lastLoggedLine(log, started.offset, started) === undefined);
    chmodSync(log, 0o600);
  }
  renameSync(log, `${log}.previous`);
  writeFileSync(log, `${reason}\n`, { mode: 0o600 });
  suite.check("a manager's startup quote refuses a replacement inode", lastLoggedLine(log, started.offset, started) === undefined);
  rmSync(log);
  symlinkSync(`${log}.previous`, log);
  suite.check("a manager's startup quote never follows a symlink", lastLoggedLine(log, started.offset, started) === undefined);
  rmSync(log);
  renameSync(`${log}.previous`, log);
  writeFileSync(log, "✗ short\n");
  suite.check("a manager's startup quote does not read before its offset after truncation", lastLoggedLine(log, started.offset, started) === undefined);
  suite.check("the existing service quote still accepts ordinary diagnostic lines", lastLoggedLine(log, 0) === "✗ short");

  if (process.platform !== "win32") await hangingManagerStart();

  for (const malformed of [true, false]) {
    const label = malformed ? "refused" : "clean";
    const space = `guidance-${label}`;
    const root = join(sandbox, label);
    const anchor = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: xdg });
    const pidfile = canonicalLocalProcessPath(MANAGER_PIDFILE, { root, space });
    if (malformed) {
      mkdirSync(dirname(pidfile), { recursive: true });
      writeFileSync(pidfile, "garbage");
    }
    const run = (...args: string[]) => {
      const options = { cwd: root, env, encoding: "utf8" as const, timeout: 60_000 };
      assertSmokeSandboxDown(anchor, args, options);
      return spawnSync(process.execPath, [cli, ...args], options);
    };
    let brokerPid: number | undefined;
    try {
      // An unprepared root deliberately exercises the supported retained launcher. A fresh
      // prepared root uses controller members and would never reach this control-plane catch.
      const result = run("up", "--open", "--no-manager", "--detach", "--space", space,
        "--server", `nats://127.0.0.1:${await freePort()}`, "--store-dir", join(root, "store"));
      const output = plain(result.stdout + result.stderr);
      const brokerRecord = join(root, ".cotal", "nats.pid");
      if (existsSync(brokerRecord)) brokerPid = Number(readFileSync(brokerRecord, "utf8").trim());
      suite.check(`${label} startup reaches the real retained broker launcher`,
        brokerPid !== undefined && probeLiveness(brokerPid) === "alive" && /✓ running in the background: nats-server \(pid \d+\) - stop with: `(?:pnpm )?cotal down`/.test(output), output);
      if (malformed) {
        // What only the operator can establish before removing the file: a manager that does not
        // answer on the mesh, so that `cotal ps` finds none, may still be running.
        const recordCheck = "The manager pidfile names no process, so cotal cannot check whether a manager still runs for this folder, and one that does not answer on the mesh may still be running. Confirm yourself that none runs before you remove that file.";
        suite.check("control-plane refusal keeps a nonzero exit", result.status === 1, output);
        suite.check("control-plane refusal preserves the cause and its own next step",
          output.includes(`! control plane degraded: the manager pidfile at ${pidfile} holds content that is not a pid ("garbage")`) &&
          output.includes("NEXT: confirm yourself that no manager runs for this folder, because one that does not answer on the mesh may still be running, then remove that file and re-run.") &&
          !output.includes("cotal ps"), output);
        suite.check("control-plane refusal never appends the fixed supervise remedy",
          !output.includes("start one with: cotal supervise"), output);
        suite.check("control-plane refusal states the spawn and retirement consequence",
          output.includes("Spawn and retirement require a functioning control plane."), output);
        // `down` refuses that pidfile too, so Next states the operator's check, then removes the file
        // and runs the broker-only start again.
        const next = plain(result.stdout).trimEnd().split("\n");
        const upRows = next.slice(next.lastIndexOf("Next") + 1).map((line) => line.trim().split(/ {2,}/));
        suite.check("a broker-only start's Next states the operator's check, then removes the pidfile and runs up --no-manager again, not a down that refuses it",
          ["cotal", "pnpm cotal"].some((launcher) => JSON.stringify(upRows) ===
            JSON.stringify([[recordCheck], [`rm ${pidfile}`, "Remove it once no manager runs for this folder"], [`${launcher} up --no-manager`, "Then refresh the stack without a manager"]])), output);
        // `down` refuses that record too, without calling it a process. Its Next states the check
        // only the operator can make before it names the removal. Nothing is stopped or removed.
        const refused = run("down", "--yes");
        const refusedOutput = plain(refused.stdout + refused.stderr);
        suite.check("down over that pidfile exits 1 and says the record names no process",
          refused.status === 1 && !refusedOutput.includes("Stop that process") &&
          plain(refused.stderr).includes(`the manager pidfile at ${pidfile} holds content that is not a pid ("garbage"), so it names no process and cotal cannot tell whether a manager still runs; refusing to remove it or report a clean stop`), refusedOutput);
        const refusedNext = plain(refused.stdout).trimEnd().split("\n");
        const downRows = refusedNext.slice(refusedNext.lastIndexOf("Next") + 1).map((line) => line.trim().split(/ {2,}/));
        suite.check("down's Next states the operator's check before the removal, then runs the same down",
          ["cotal", "pnpm cotal"].some((launcher) => JSON.stringify(downRows) === JSON.stringify([
            [recordCheck],
            [`rm ${pidfile}`, "Remove it once no manager runs for this folder"],
            [`${launcher} down --yes`, "Then stop the stack"],
          ])), refusedOutput);
        suite.check("down keeps that pidfile and the broker",
          readFileSync(pidfile, "utf8") === "garbage" && brokerPid !== undefined && probeLiveness(brokerPid) === "alive", refusedOutput);
        // This fixture started no manager (--no-manager), so it knows none runs for this folder.
        rmSync(pidfile);
        const again = run("up", "--no-manager");
        const againOutput = plain(again.stdout + again.stderr);
        suite.check("that up --no-manager, once the pidfile is removed, refreshes the stack broker-only and exits 0",
          again.status === 0 && againOutput.includes("already running") && !existsSync(pidfile) && !againOutput.includes("control plane degraded"), againOutput);
        suite.check("control-plane refusal does not claim the manager or delivery daemon started",
          !/✓.*(?:manager|delivery daemon)/.test(output), output);
      } else {
        suite.check("clean broker-only startup exits successfully without degraded guidance",
          result.status === 0 && !output.includes("control plane degraded") && !output.includes("start one with: cotal supervise"), output);
      }
    } finally {
      // Only the fixture's own malformed bytes can be removed; never discard a successor's record.
      if (malformed && existsSync(pidfile) && readFileSync(pidfile, "utf8") === "garbage") rmSync(pidfile);
      const down = run("down", "--yes");
      let stopped = brokerPid === undefined || probeLiveness(brokerPid) === "dead";
      for (let i = 0; !stopped && i < 100; i++) {
        await new Promise((r) => setTimeout(r, 50));
        stopped = probeLiveness(brokerPid!) === "dead";
      }
      suite.check(`${label} teardown stops its owned broker`, down.status === 0 && stopped, down.stdout + down.stderr);
      if (down.status !== 0 || !stopped) cleaned = false;
    }
  }
} finally {
  // A failed stop retains the private stores for inspection instead of unlinking live state.
  if (cleaned) rmSync(sandbox, { recursive: true, force: true });
  else console.error(`retained owned test stores: ${sandbox}`);
  suite.finish();
}

/** A manager that hangs while it starts: the start says that it still waits and where the manager logs, and it finishes once the manager goes on. */
async function hangingManagerStart(): Promise<void> {
  const space = "guidance-hanging", root = join(sandbox, "hanging");
  const anchor = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: xdg });
  const pidfile = canonicalLocalProcessPath(MANAGER_PIDFILE, { root, space });
  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const child = spawn(process.execPath, [cli, "up", "--open", "--detach", "--space", space,
    "--server", `nats://127.0.0.1:${await freePort()}`, "--store-dir", join(root, "store")], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  let stdout = "", stderr = "", manager: number | undefined;
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  try {
    while (child.exitCode === null && manager === undefined) {
      const recorded = existsSync(pidfile) ? Number.parseInt(readFileSync(pidfile, "utf8"), 10) : 0;
      if (recorded > 0) { process.kill(recorded, "SIGSTOP"); manager = recorded; } else await pause(10);
    }
    const waits = /still waiting for the manager to start \(log: (.+)\), \d+ s so far/;
    for (const until = Date.now() + 25_000; Date.now() < until && !waits.test(plain(stderr));) await pause(100);
    if (manager !== undefined) process.kill(manager, "SIGCONT");
    const [code] = await closed;
    suite.check("a start whose manager hangs says that it still waits, and names the manager's log", existsSync(waits.exec(plain(stderr))?.[1] ?? ""), stdout + stderr);
    suite.check("that start finishes once the manager goes on", code === 0 && manager !== undefined && probeLiveness(manager) === "alive" && /✓ running in the background: .*manager/.test(plain(stdout)), stdout + stderr);
  } finally {
    const args = ["down", "--yes"], options = { cwd: root, env, encoding: "utf8" as const, timeout: 60_000 };
    assertSmokeSandboxDown(anchor, args, options);
    const down = spawnSync(process.execPath, [cli, ...args], options);
    suite.check("the hanging start's stack stops", down.status === 0, down.stdout + down.stderr);
    if (down.status !== 0) cleaned = false;
  }
}
