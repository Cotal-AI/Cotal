/** The Windows half of the remote-space custody check, against the real process table. Run only on a Windows runner:
 * the "Native cell" workflow runs one smoke file on windows-latest and windows-2022, with the suite path as its input.
 *
 * It shows what the stand-in listing of update-remote-custody-win32.smoke.ts cannot: that Windows PowerShell lists the real
 * process table inside the limit, that nothing of this installation reads as a supervisor when nothing runs, and that a real
 * process whose command line holds `supervise --space <space>` or `__machine-manager --space <space>` reads as one.
 *
 * It does not start a Manager, and the "hosted" case is a process carrying the hosted verb, not the machine service. The
 * issue's own state (a signed-in remote space, no Manager) is read through the real custody check with no platform spoof; the
 * packed `cotal update --self` through a registry is the hosted update cell, which this does not replace.
 *
 * Evidence lines are `NATIVE-EVIDENCE {json}`. They hold process names, process ids, counts and milliseconds, never a command line.
 */
import rawAssert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countedAssert, emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform !== "win32") skipSuite("Windows process listing; run on a Windows runner");
const counted = countedAssert(rawAssert);
const assert: typeof rawAssert = counted.assert;
const cells = counted.cells;
const evidence = (record: Record<string, unknown>): void => console.log(`NATIVE-EVIDENCE ${JSON.stringify(record)}`);

const root = mkdtempSync(join(tmpdir(), "cotal-update-remote-native-"));
const home = join(root, "home"), config = join(root, "config"), project = join(root, "project");
for (const path of [home, config, project, join(project, ".cotal")]) mkdirSync(path, { recursive: true });
process.env.COTAL_HOME = join(home, ".cotal");
process.env.XDG_CONFIG_HOME = config;
process.env.DO_NOT_TRACK = "1";
process.env.NO_COLOR = "1";

const { recordMesh, setCurrent, userAuthStateDir } = await import("@cotal-ai/workspace");
const { readManagerContinuity } = await import("../src/commands/update.js");
const { supervisorMayServe } = await import("../src/lib/manager-proc.js");

const entry = realpathSync(process.argv[1]!);
const space = `update-remote-native-${process.pid}`;
const idle = "setInterval(() => {}, 1 << 30)";
const decoys: ChildProcess[] = [];

/** Start a process of this installation whose command line carries `verb` and the space, and wait until it is listed. */
async function decoy(verb: string, forSpace: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", idle, entry, verb, "--space", forSpace], { stdio: "ignore", windowsHide: true });
  decoys.push(child);
  await once(child, "spawn");
  return child;
}
async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    await once(child, "exit");
  }
  decoys.splice(decoys.indexOf(child), 1);
}
/** `supervisorMayServe` with its duration, for the evidence line. */
function timed(name: string, forSpace: string): { result: boolean; ms: number } {
  const started = performance.now();
  const result = supervisorMayServe(forSpace, entry);
  const ms = Math.round(performance.now() - started);
  evidence({ cell: name, mayServe: result, ms });
  return { result, ms };
}

const broker = createServer((socket) => { socket.on("error", () => {}); socket.end('INFO {"server_id":"update-remote-native","version":"2.12.12","proto":1,"max_payload":1048576,"auth_required":true}\r\n'); });
const exchange = createServer((socket) => socket.destroy());
try {
  await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => exchange.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(exchange.address() as { port: number }).port}`, idp = `${base}/api/auth`;
  const state = userAuthStateDir(project, space);
  mkdirSync(state, { recursive: true });
  const sentinel = join(state, "sentinel.creds");
  writeFileSync(sentinel, "synthetic-sentinel-not-used");
  recordMesh({
    space, server: `nats://127.0.0.1:${(broker.address() as { port: number }).port}`, root: project, mode: "user", origin: "manual",
    ts: new Date().toISOString(),
    userAuth: { provider: "cotal", remote: true, idp: { url: idp, issuer: idp, audience: idp }, endpoints: { url: base }, sentinelCredsPath: sentinel },
  });
  setCurrent(space);

  // 1. Nothing of this installation runs: false, three times, with how long each listing took.
  const idleSamples = [timed("nothing-running-1", space), timed("nothing-running-2", space), timed("nothing-running-3", space)];
  for (const [index, sample] of idleSamples.entries()) assert.equal(sample.result, false, `sample ${index + 1}: with nothing of this installation running, no supervisor may serve the space`);
  assert.ok(idleSamples.every(sample => sample.ms < 60_000), "each listing finished inside its limit");

  // 2. The issue's state, through the real custody check with the real platform: a signed-in remote space and no Manager.
  {
    const lines: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    let outcome: string;
    try { outcome = await readManagerContinuity({ space }); }
    catch (error) { outcome = `refused: ${error instanceof Error ? error.message : String(error)}`; }
    finally { console.log = log; }
    const out = lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
    evidence({ cell: "remote-space-no-manager", outcome: outcome.startsWith("refused: ") ? "refused" : outcome, claimsManagerHere: out.includes("a manager for this mesh runs on this machine"), saysElsewhere: out.includes("runs elsewhere") });
    assert.equal(outcome, "none", `the update goes on when no Manager runs here: ${outcome}`);
    assert.ok(out.includes("runs elsewhere; no custody on this machine"), "and says the Manager runs elsewhere");
    assert.ok(!out.includes("a manager for this mesh runs on this machine"), "and does not claim one runs here");
  }

  // 3. A real process whose command line is `supervise --space <space>` of this installation: true, and the read follows.
  {
    const supervisor = await decoy("supervise", space);
    evidence({ cell: "supervise-process", pid: supervisor.pid, name: "node.exe" });
    const served = timed("supervise-this-space", space);
    assert.equal(served.result, true, "a supervise process of this installation serving the space may hold custody");
    assert.equal(timed("supervise-other-space", `${space}-other`).result, false, "and holds none for another space");
    const lines: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    let outcome: string;
    try { outcome = await readManagerContinuity({ space }); }
    catch (error) { outcome = `refused: ${error instanceof Error ? error.message : String(error)}`; }
    finally { console.log = log; }
    assert.notEqual(outcome, "none", "the read follows while a supervisor of this installation serves the space");
    assert.ok(lines.join("\n").includes("a manager for this mesh runs on this machine; reading its custody"), "and the line is printed because the read follows");
    await stop(supervisor);
  }

  // 4. A process carrying the verb of a Manager the machine service hosts: true.
  {
    const hosted = await decoy("__machine-manager", space);
    evidence({ cell: "hosted-verb-process", pid: hosted.pid, name: "node.exe" });
    assert.equal(timed("hosted-this-space", space).result, true, "a Manager hosted by the machine service may hold custody");
    assert.equal(timed("hosted-other-space", `${space}-other`).result, false, "and holds none for another space");
    await stop(hosted);
  }

  // 5. After the processes are gone: false again.
  assert.equal(timed("nothing-running-after", space).result, false, "once they exit, nothing may serve the space");

  console.log(`update-remote-custody-win32-native: ok (${cells()} checks)`);
  emitSentinel({ passed: cells(), failed: 0 });
} finally {
  for (const child of decoys) child.kill();
  broker.close();
  exchange.close();
  rmSync(root, { recursive: true, force: true });
}
