import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { openVerified, queryDaemon } from "../../daemon/client.js";
import { DAEMON_PROTOCOL_VERSION, type DaemonPaths } from "../../daemon/endpoint.js";
import { systemdUserUnitDirectory } from "../../daemon/install-cli-helpers.js";
import { unitReceiptFile } from "../../daemon/install.js";
import { unitValue } from "../../daemon/install-linux-repair.js";
import { sourceEditFile } from "../../daemon/install-source-edit.js";
import { processBirth, readLifetimeRecord } from "../../daemon/lifetime.js";
import { linuxManagerAlive } from "../../daemon/manager-host-linux.js";
import { offlineManagerOccurrences } from "../../daemon/manager-unit-offline.js";
import { encode } from "../../daemon/protocol.js";
import { repairReplies } from "../../daemon/service-repair.js";
import { DAEMON_SYSTEMD_START_TIMEOUT_SEC } from "../../daemon/startup-recovery.js";

const unit = "cotal-daemon.service";
type Seat = { id: string; pid: number; lifecycleUid: string };
type Exercise = {
  manager: { pid: number; instanceId: string }; before: { pid: number; version: string }; previous: Seat;
  seat(): Promise<Seat>; space: string; reply(text: string): Promise<string>; newSeat(): Promise<void>;
  beginBusy(): { entered: Promise<unknown>; work: Promise<Record<string, unknown>>; release(): void };
  check(name: string, passed: boolean): void;
};
type Fixture = { arm: string; cliNode: string; cliEntry: string; root: string; env: NodeJS.ProcessEnv; paths: DaemonPaths; fixture: string; nativeEnv: NodeJS.ProcessEnv };

// Every native request still goes to the real user manager. Only the Repair process's
// transport and one selected launch are faulted in these disposable installs.
function instrument(entry: string, env: NodeJS.ProcessEnv, replacement: boolean, arm: string, marker: string, sourcePath: string, paths: DaemonPaths): void {
  const source = readFileSync(entry, "utf8");
  const at = source.indexOf("\n") + 1;
  const test = `
import * as moveFs from 'node:fs';
import { Socket as MoveSocket } from 'node:net';
import { syncBuiltinESMExports as syncMoveFs } from 'node:module';
if (process.argv[2] === 'daemon' && process.argv[3] === 'serve' && process.env.INVOCATION_ID) {
  Object.assign(process.env, ${JSON.stringify(env)});
  if (${replacement && arm === "restore"}) { moveFs.writeFileSync(${JSON.stringify(marker)}, 'replacement-started'); process.exit(71); }
}
if (${replacement} && process.argv.includes('--apply') && process.env.COTAL_TEST_CUT_MOVE === '1') {
  if (${["before-unit", "between-files"].includes(arm)}) {
    const rename = moveFs.default.renameSync;
    moveFs.default.renameSync = function(from, to) {
      rename(from, to);
      if (to === ${JSON.stringify(arm === "before-unit" ? sourceEditFile(paths.state) : sourcePath)}) {
        moveFs.writeFileSync(${JSON.stringify(marker)}, ${JSON.stringify(arm)});
        process.kill(process.pid, 'SIGKILL');
      }
    };
    syncMoveFs();
  }
  const write = MoveSocket.prototype.write;
  MoveSocket.prototype.write = function(data, ...args) {
    let request;
    try { request = JSON.parse(String(data)); } catch {}
    if (request?.op === 'daemon-retain-stop' && request.commit === true) {
      moveFs.writeFileSync(${JSON.stringify(marker)}, 'commit-boundary');
      if (${["killed", "line-changed"].includes(arm)}) process.kill(process.pid, 'SIGKILL');
      const emit = this.emit;
      let reply = '';
      this.emit = function(event, ...values) {
        if (event === 'data') {
          reply += String(values[0]);
          if (!reply.includes('\\n')) return true;
          const answer = JSON.parse(reply.slice(0, reply.indexOf('\\n')));
          if (${arm === "manager-gone"} && answer.id === request.id && answer.ok === true) {
            moveFs.writeFileSync(${JSON.stringify(marker)}, 'commit-accepted');
            process.kill(process.pid, 'SIGKILL');
          }
          moveFs.writeFileSync(${JSON.stringify(marker)}, 'commit-reply-cut');
          this.destroy();
          return false;
        }
        return emit.call(this, event, ...values);
      };
    }
    return write.call(this, data, ...args);
  };
}
`;
  writeFileSync(entry, source.slice(0, at) + test + source.slice(at));
}

export async function startRepairMoveFixture({ arm, cliNode, cliEntry, root, env, paths, fixture, nativeEnv: suiteEnv }: Fixture) {
  // The earlier cells put a stand-in systemctl first on PATH, which names the sandbox's unit folder.
  const withoutStandIn = (path = "") => path.split(":").filter(dir => dir !== join(root, "native")).join(":");
  const nativeEnv: NodeJS.ProcessEnv = { ...suiteEnv, PATH: withoutStandIn(suiteEnv.PATH) };
  // This process also serves the sign-in and access checks the service waits for, so a unit command never blocks it.
  const ctl = async (...args: string[]) => (await promisify(execFile)("/usr/bin/systemctl", ["--user", ...args], { env: nativeEnv, encoding: "utf8", timeout: 95_000 })).stdout;
  const startRefused = async () => {
    const state = await ctl("show", "-p", "ActiveState", "-p", "SubState", "-p", "Result", unit);
    // The old owner's SIGKILL also triggers auto-restart. Require evidence that a
    // subsequent start actually failed, rather than counting the initial signal.
    return /^SubState=auto-restart$/m.test(state) && /^Result=exit-code$/m.test(state) || /^ActiveState=failed$/m.test(state) && /^Result=(?:exit-code|start-limit-hit)$/m.test(state);
  };
  const sourcePath = join(systemdUserUnitDirectory(nativeEnv), unit);
  assert.equal((await ctl("show", "-p", "LoadState", "--value", unit)).trim(), "not-found", "use a disposable account with an unused default daemon unit");
  assert.ok(!existsSync(sourcePath), "the disposable user already has a background service definition");
  assert.ok(!existsSync(paths.socket), "the earlier cells left their endpoint behind");
  // The earlier service-connection cells write a stand-in receipt in the private sandbox.
  if (existsSync(unitReceiptFile(paths))) {
    const stub = JSON.parse(readFileSync(unitReceiptFile(paths), "utf8"));
    assert.equal(stub.unitPath, join(root, "config/systemd/user", unit));
    rmSync(unitReceiptFile(paths));
  }
  const marker = join(root, "move-boundary"), receiptPath = unitReceiptFile(paths);
  const version = arm === "equal" ? "0.151.2" : "0.151.3";
  const secondPrefix = join(root, "second-install");
  execFileSync("npm", ["install", "-g", "--prefix", secondPrefix, "--ignore-scripts", "--offline", "--no-audit", join(fixture, `cotal-ai-${version}.tgz`)], { env, timeout: 120_000 });
  const second = join(secondPrefix, "lib/node_modules/cotal-ai/dist/cotal.js");
  // The suite's own commands share this object, so Setup and status see the same user manager as the service.
  const installed = Object.assign(env, { USER: nativeEnv.USER, LOGNAME: nativeEnv.LOGNAME, DBUS_SESSION_BUS_ADDRESS: nativeEnv.DBUS_SESSION_BUS_ADDRESS, COTAL_NO_UPDATE_CHECK: "1", PATH: withoutStandIn(env.PATH) });
  // Neither install shares its package files with the other, even in the equal-version arm.
  instrument(cliEntry, installed, false, arm, marker, sourcePath, paths);
  instrument(second, installed, true, arm, marker, sourcePath, paths);
  const answers: string[] = [];
  const run = async (entry: string, args: string[], extra: NodeJS.ProcessEnv = {}) => {
    const process = spawn(cliNode, [entry, "daemon", ...args, "--json"], { cwd: root, env: { ...installed, ...extra }, timeout: 220_000, killSignal: "SIGKILL" });
    let stdout = "", stderr = "";
    process.stdout.on("data", chunk => { stdout += String(chunk); });
    process.stderr.on("data", chunk => { stderr += String(chunk); });
    const [exit, signal] = await once(process, "close");
    const doc = stdout ? JSON.parse(stdout) : undefined;
    answers.push(JSON.stringify({ args, exit, signal, doc, stderr }));
    return { exit, signal, doc, stderr };
  };
  const close = async () => {
    try { await ctl("disable", "--now", unit); }
    finally { rmSync(sourcePath, { force: true }); await ctl("unset-environment", "COTAL_HOME"); await ctl("daemon-reload"); }
  };
  const source = `[Unit]\nDescription=Cotal machine daemon\n\n[Service]\nType=notify\nNotifyAccess=all\nTimeoutStartSec=${DAEMON_SYSTEMD_START_TIMEOUT_SEC}\nEnvironment=PATH=${unitValue(installed.PATH!)}\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nExecStart=${[cliNode, cliEntry, "daemon", "serve"].map(part => unitValue(part, true)).join(" ")}\nRestart=always\nRestartSec=2\nTimeoutStopSec=90\nKillMode=mixed\nOOMPolicy=continue\n\n[Install]\nWantedBy=default.target\n`;
  let child;
  let published = false;
  try {
    mkdirSync(dirname(sourcePath), { recursive: true, mode: 0o700 });
    mkdirSync(paths.state, { recursive: true, mode: 0o700 });
    writeFileSync(sourcePath, source, { flag: "wx", mode: 0o600 });
    published = true;
    writeFileSync(receiptPath, `${JSON.stringify({ v: 1, mechanism: "systemd-user", unit, unitPath: sourcePath, unitSha256: createHash("sha256").update(source).digest("hex"), installedAt: new Date().toISOString() })}\n`, { flag: "wx", mode: 0o600 });
    // Setup refuses a shell home that the user manager would not give the service.
    await ctl("set-environment", `COTAL_HOME=${installed.COTAL_HOME}`);
    await ctl("daemon-reload");
    await ctl("enable", unit);
    child = spawn("/usr/bin/systemctl", ["--user", "start", unit], { env: nativeEnv, stdio: "inherit" });
    const [exit] = await once(child, "close");
    assert.equal(exit, 0, "systemd did not start the first installation");
  } catch (error) { if (published) await close(); throw error; }
  const status = async () => {
    const result = await queryDaemon({ paths });
    assert.ok(result.ok, JSON.stringify(result));
    return result.result;
  };
  const plan = async () => {
    const result = await run(second, ["repair"]);
    assert.equal(result.exit, 0, JSON.stringify(result));
    return result.doc.result;
  };
  /** What the service and the recorded units answer when Repair doesn't offer to keep the agents. */
  const whyNotKept = async () => {
    const socket = await openVerified({ paths });
    const replies = repairReplies(socket);
    try {
      const id = randomUUID().replaceAll("-", "");
      const answer = replies.read(id, 70_000);
      socket.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, op: "daemon-retain-stop" }));
      const reply = JSON.parse(await answer);
      const units = await offlineManagerOccurrences(paths, installed.COTAL_HOME!).catch(error => String(error));
      return JSON.stringify({ error: reply.error, pid: reply.result?.pid, managers: reply.result?.managers, lock: readLifetimeRecord(paths.lock), units });
    } catch (error) { return String(error); }
    finally { replies.close(); socket.destroy(); }
  };
  const apply = (digest: string, cut = false) => run(second, ["repair", "--apply", digest, "--yes"], cut ? { COTAL_TEST_CUT_MOVE: "1" } : {});
  const exercise = async (probe: Exercise) => {
    const { manager, before, previous, space } = probe;
    if (arm === "line-changed") {
      // An update names another copy of Node for the service's next start. The process that runs keeps the one it began with.
      const node = join(root, "another-node"), was = readFileSync(sourcePath, "utf8"), now = was.replace(`ExecStart=${unitValue(cliNode, true)} `, `ExecStart=${unitValue(node, true)} `);
      assert.notEqual(now, was);
      copyFileSync(cliNode, node);
      writeFileSync(sourcePath, now, { mode: 0o600 });
      writeFileSync(receiptPath, `${JSON.stringify({ ...JSON.parse(readFileSync(receiptPath, "utf8")), unitSha256: createHash("sha256").update(now).digest("hex") })}\n`, { mode: 0o600 });
    }
    const oldSource = readFileSync(sourcePath, "utf8"), oldReceipt = readFileSync(receiptPath, "utf8");
    const managerBirth = processBirth(manager.pid), seatBirth = processBirth(previous.pid), ownerBirth = processBirth(before.pid);
    assert.ok(managerBirth && seatBirth && ownerBirth);
    const managerUnit = /cotal-manager-[a-f0-9-]+\.service/.exec(readFileSync(`/proc/${manager.pid}/cgroup`, "utf8"))?.[0];
    assert.ok(managerUnit);
    assert.equal(await probe.reply("before"), `${previous.pid}:retain-hosted:before`);
    // On a computer in use, other software reloads the user manager while the service runs. One arm keeps the fresh start.
    if (arm !== "equal") {
      await ctl("daemon-reload");
      assert.match(await ctl("show", unit, "--property=ExecStart", "--value"), / pid=0 /);
      assert.equal((await ctl("show", unit, "--property=MainPID", "--value")).trim(), String(before.pid));
    }
    const reviewed = await plan();
    if (reviewed.steps[0].change !== "Use this app for the background service. Running agents keep running.")
      assert.fail(`Repair didn't offer to keep the agents: ${JSON.stringify(reviewed.steps[0])}; ${await whyNotKept()}`);
    if (arm === "busy") {
      let busy = probe.beginBusy();
      const deadline = Date.now() + 20_000;
      try {
        for (;;) {
          const early = await Promise.race([busy.entered.then(() => undefined), busy.work, delay(8000, { error: "no answer" } as Record<string, unknown>)]);
          if (!early) break;
          // The plan's own hold can outlive its connection for a moment, and the service then says to try again.
          const held = (early.error as { code?: string } | undefined)?.code === "HANDOFF_BUSY";
          assert.ok(held && Date.now() < deadline, `refresh did not reach the catalog gate: ${JSON.stringify(early)}`);
          busy.release();
          await delay(250);
          busy = probe.beginBusy();
        }
        const rejected = await apply(reviewed.digest);
        assert.equal(rejected.doc?.error?.cause?.code, "HANDOFF_BUSY", JSON.stringify(rejected));
        assert.match(rejected.doc.error.message, /refreshing the account/);
        assert.match(JSON.stringify(rejected.doc), /Nothing was changed/);
      } finally { busy.release(); await busy.work; }
    } else if (arm === "control") {
      // Planning alone must release the hold, including seat admission.
      await plan();
    } else {
      const partial = arm === "before-unit" || arm === "between-files";
      const killed = arm === "killed" || arm === "line-changed";
      const result = await apply(reviewed.digest, partial || killed || ["cut", "manager-gone"].includes(arm));
      if (arm === "restore") assert.match(JSON.stringify(result.doc), /RETAINED_MOVE_RESTORED/);
      else if (arm === "cut") {
        assert.equal(readFileSync(marker, "utf8"), "commit-reply-cut");
        assert.equal(result.exit, 0, JSON.stringify(result));
      } else if (partial || killed || arm === "manager-gone") {
        assert.equal(readFileSync(marker, "utf8"), partial ? arm : killed ? "commit-boundary" : "commit-accepted");
        assert.equal(readFileSync(sourcePath, "utf8").includes(second), arm !== "before-unit");
        assert.equal(result.signal, "SIGKILL");
        if (partial) {
          assert.equal(readFileSync(receiptPath, "utf8"), oldReceipt);
          // A normal explicit stop also stops Managers. Simulate owner loss, then
          // let the real user manager start from the definition on disk.
          await ctl("daemon-reload");
          process.kill(before.pid, "SIGKILL");
          if (arm === "between-files") {
            await ctl("start", "--no-block", unit);
            const deadline = Date.now() + 30_000;
            while (!await startRefused()) {
              assert.ok(Date.now() < deadline, "the torn receipt did not cause an observed native startup refusal");
              await delay(100);
            }
            assert.equal(readFileSync(receiptPath, "utf8"), oldReceipt);
            assert.ok(!linuxManagerAlive({ pid: before.pid, birth: ownerBirth }));
          } else {
            await ctl("restart", unit);
            assert.notEqual((await status()).pid, before.pid);
          }
        }
        if (arm === "manager-gone") {
          for (let tries = 0; tries < 240; tries++) {
            const current = await status().catch(() => undefined);
            if (current && current.pid !== before.pid && current.version === version) break;
            await delay(250);
          }
          const current = await status();
          assert.notEqual(current.pid, before.pid);
          assert.equal(current.version, version);
          await ctl("stop", managerUnit);
          assert.ok(!linuxManagerAlive({ pid: manager.pid, birth: managerBirth }));
        }
        const recovery = await plan();
        assert.match(recovery.steps[0].found, /did not finish/);
        const recovered = await apply(recovery.digest);
        assert.equal(recovered.exit, 0, JSON.stringify(recovered));
      } else assert.equal(result.exit, 0, JSON.stringify(result));
    }
    const after = await status();
    const finalSource = readFileSync(sourcePath, "utf8"), finalReceipt = readFileSync(receiptPath, "utf8");
    const moves = ["normal", "equal", "cut", "manager-gone"].includes(arm) || arm === "between-files" && finalSource.includes(second);
    const ownerChanges = moves || ["restore", "before-unit", "between-files"].includes(arm);
    assert.equal(after.version, moves ? version : before.version);
    assert.equal(after.pid !== before.pid, ownerChanges);
    const command = readFileSync(`/proc/${after.pid}/cmdline`, "utf8");
    const launcher = command.split("\0").find(part => /daemon-[a-f0-9]{64}\.mjs$/.test(part));
    assert.ok(launcher && readFileSync(launcher, "utf8").includes(JSON.stringify(moves ? second : cliEntry)), "the answering lock owner used the intended install");
    assert.equal(finalSource === oldSource, !moves);
    assert.equal(finalReceipt === oldReceipt, !moves);
    assert.equal(JSON.parse(finalReceipt).unitSha256, createHash("sha256").update(finalSource).digest("hex"));
    assert.ok(!existsSync(sourceEditFile(paths.state)));
    if (arm === "manager-gone") { probe.check(`MOVE ${arm}: installation and recovery after the recorded Manager exited`, true); return; }
    if (arm === "restore") assert.equal(readFileSync(marker, "utf8"), "replacement-started");
    if (!ownerChanges) assert.equal(processBirth(before.pid), ownerBirth);
    const hosted = after.managers?.find(row => row.space === space);
    assert.equal(hosted?.instanceId, manager.instanceId);
    assert.equal(hosted?.pid, manager.pid);
    assert.equal(processBirth(manager.pid), managerBirth);
    assert.deepEqual(await probe.seat(), previous);
    assert.equal(processBirth(previous.pid), seatBirth);
    assert.equal(await probe.reply("after"), `${previous.pid}:retain-hosted:after`);
    await probe.newSeat();
    probe.check(`MOVE ${arm}: installation, Manager and seat identity, replies and new admission`, true);
  };
  return { child, close, async exercise(probe: Exercise) {
    try { await exercise(probe); }
    catch (error) {
      const log = readFileSync(join(paths.state, "daemon.log"), "utf8").split("\n").slice(-40);
      console.log(`Repair answers:\n${answers.join("\n")}\ndaemon.log:\n${log.join("\n")}`);
      throw error;
    }
  } };
}
