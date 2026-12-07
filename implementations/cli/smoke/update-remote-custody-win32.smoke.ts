/** On Windows a signed-in remote space with no Manager on this computer must not stop an update. The custody check asks whether a
 * supervisor that loaded this installation may serve the space, as it does on every other platform, and reads the exchange only
 * when one may. This drives the real check with the platform set to win32 and a stand-in `powershell.exe` that prints a chosen
 * process list, so the real Windows listing code (its parsing, its attribution, its refusals) runs on any platform. It starts no
 * Manager and reaches no registry: the broker greets and hangs up, and the exchange address refuses every connection.
 * What it does not show: that PowerShell lists the real process table, and how a supervisor of another installation or an entry
 * this installation cannot prove is attributed. Under this spoof `process.getuid` still exists, so attribution judges by user
 * first and answers "foreign" where real Windows answers "unknown" and refuses. The Windows-only suite covers those.
 * Run: pnpm smoke:update-remote-custody-win32
 */
import rawAssert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";

const counted = countedAssert(rawAssert);
const assert: typeof rawAssert = counted.assert;
const cells = counted.cells;

const root = mkdtempSync(join(tmpdir(), "cotal-update-remote-win32-"));
const home = join(root, "home"), config = join(root, "config"), project = join(root, "project"), system = join(root, "windows");
for (const path of [home, config, project, join(project, ".cotal")]) mkdirSync(path, { recursive: true, mode: 0o700 });
process.env.COTAL_HOME = join(home, ".cotal");
process.env.XDG_CONFIG_HOME = config;
process.env.DO_NOT_TRACK = "1";
process.env.NO_COLOR = "1";

// The Windows listing runs `<SystemRoot>\System32\WindowsPowerShell\v1.0\powershell.exe`. Point SystemRoot at a folder whose
// powershell.exe prints the file the cell chose, or fails when the cell chose none.
const shellDir = join(system, "System32", "WindowsPowerShell", "v1.0");
mkdirSync(shellDir, { recursive: true });
writeFileSync(join(shellDir, "powershell.exe"), '#!/bin/sh\n[ -f "$COTAL_FAKE_PS_LISTING" ] || exit 3\ncat "$COTAL_FAKE_PS_LISTING"\n', { mode: 0o700 });
chmodSync(join(shellDir, "powershell.exe"), 0o700);
process.env.SystemRoot = system;

const { recordMesh, setCurrent, userAuthStateDir } = await import("@cotal-ai/workspace");
const { readManagerContinuity } = await import("../src/commands/update.js");
const { supervisorMayServe } = await import("../src/lib/manager-proc.js");

const entry = realpathSync(process.argv[1]!);
const space = `update-remote-win32-${process.pid}`;
let listings = 0;
const listing = (rows: { pid: number; name: string; command: string | null }[]): string => {
  const file = join(root, `listing-${++listings}.json`);
  writeFileSync(file, JSON.stringify([{ ProcessId: process.pid, Name: "node.exe", CommandLine: `"${process.execPath}" "${entry}" update --self` },
    ...rows.map(row => ({ ProcessId: row.pid, Name: row.name, CommandLine: row.command }))]));
  return file;
};
const quoted = (...words: string[]) => words.map(word => `"${word}"`).join(" ");

/** Run `body` with the platform reported as Windows and the stand-in listing in place. */
async function onWindows<T>(file: string | undefined, body: () => Promise<T> | T): Promise<T> {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  if (file === undefined) delete process.env.COTAL_FAKE_PS_LISTING; else process.env.COTAL_FAKE_PS_LISTING = file;
  Object.defineProperty(process, "platform", { value: "win32" });
  try { return await body(); } finally { Object.defineProperty(process, "platform", platform); }
}

/** The outcome of the update's custody read and every line it printed. */
async function read(file: string | undefined): Promise<{ outcome: string; out: string }> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    const outcome = await onWindows(file, async () => {
      try { return await readManagerContinuity({ space }); }
      catch (error) { return `refused: ${error instanceof Error ? error.message : String(error)}`; }
    });
    return { outcome, out: lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "") };
  } finally { console.log = log; }
}

// The broker greets like a NATS server and then hangs up, so the sweep counts the mesh as live. A broker that answers nothing is
// swept as offline, and an offline mesh is skipped by a later line whatever the platform, which would hide the line under test.
const broker = createServer((socket) => { socket.on("error", () => {}); socket.end('INFO {"server_id":"update-remote-custody-win32","version":"2.12.12","proto":1,"max_payload":1048576,"auth_required":true}\r\n'); });
const exchange = createServer((socket) => socket.destroy());
try {
  await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => exchange.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(exchange.address() as { port: number }).port}`, idp = `${base}/api/auth`;
  const state = userAuthStateDir(project, space);
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const sentinel = join(state, "sentinel.creds");
  writeFileSync(sentinel, "synthetic-sentinel-not-used", { mode: 0o600 });
  recordMesh({
    space, server: `nats://127.0.0.1:${(broker.address() as { port: number }).port}`, root: project, mode: "user", origin: "manual",
    ts: new Date().toISOString(),
    userAuth: { provider: "cotal", remote: true, idp: { url: idp, issuer: idp, audience: idp }, endpoints: { url: base }, sentinelCredsPath: sentinel },
  });
  setCurrent(space);

  // 1. The reported state: a remote space is recorded and nothing of this installation runs here.
  {
    const nothing = listing([{ pid: 4100, name: "explorer.exe", command: "C:\\Windows\\explorer.exe" }]);
    const { outcome, out } = await read(nothing);
    assert.ok(!out.includes("a manager for this mesh runs on this machine"), `it does not claim a Manager runs here when none does: ${out}`);
    assert.ok(out.includes(`${space}: this mesh's manager runs elsewhere; no custody on this machine`), `it says the Manager runs elsewhere: ${out}`);
    assert.equal(outcome, "none", `a remote space with no supervisor of this installation is not custody here: ${outcome}`);
  }

  // 2. A supervisor of this installation that names the space is custody here: the read follows, and the refusing exchange ends it.
  {
    const serving = listing([{ pid: 4200, name: "node.exe", command: quoted(process.execPath, entry) + ` supervise --space ${space}` }]);
    const { outcome, out } = await read(serving);
    assert.notEqual(outcome, "none", "a supervisor of this installation serving the space is read, not reported as running elsewhere");
    assert.ok(outcome.startsWith("refused: "), `an exchange that answers nothing ends the read in a refusal: ${outcome}`);
    assert.ok(out.includes("a manager for this mesh runs on this machine; reading its custody"), `the line is printed when the read follows: ${out}`);
    assert.ok(!out.includes("runs elsewhere"), `it does not also say the manager runs elsewhere: ${out}`);
  }

  // 3. A supervisor of this installation that names another space is not custody of this one.
  {
    const other = listing([{ pid: 4300, name: "node.exe", command: quoted(process.execPath, entry) + ` supervise --space ${space}-other` }]);
    const { outcome } = await read(other);
    assert.equal(outcome, "none", `a supervisor of another space adds no custody here: ${outcome}`);
  }

  // 4. The Manager the machine daemon hosts runs as `__machine-manager`. It is custody of this installation like `supervise` is.
  {
    const hosted = listing([{ pid: 4500, name: "node.exe", command: quoted(process.execPath, entry) + ` __machine-manager --space ${space} --runtime pty --console-port 0` }]);
    assert.equal(await onWindows(hosted, () => supervisorMayServe(space, entry)), true, "a daemon-hosted Manager of this installation may serve its space");
    assert.equal(await onWindows(hosted, () => supervisorMayServe(`${space}-other`, entry)), false, "and not another space");
    const { outcome, out } = await read(hosted);
    assert.notEqual(outcome, "none", "a daemon-hosted Manager serving the space is read, not reported as running elsewhere");
    assert.ok(out.includes("a manager for this mesh runs on this machine; reading its custody"), `the read follows: ${out}`);
  }

  // 5. A process listing that cannot be read is a refusal that says so. It is neither "none" nor "a Manager runs here".
  {
    const { outcome, out } = await read(undefined);
    assert.ok(outcome.startsWith("refused: ") && outcome.includes("Windows process inspection could not list the process table"), `an unreadable listing refuses with that reason: ${outcome}`);
    assert.ok(!out.includes("a manager for this mesh runs on this machine"), `and claims nothing: ${out}`);
  }

  // 6. A node process whose command line cannot be read refuses, as it does for the stopped-mesh check.
  {
    const unreadable = listing([{ pid: 4600, name: "node.exe", command: null }]);
    const { outcome } = await read(unreadable);
    assert.ok(outcome.startsWith("refused: ") && outcome.includes("has no readable command line"), `an unreadable node command line refuses: ${outcome}`);
  }

  console.log(`update-remote-custody-win32: ok (${cells()} checks)`);
  emitSentinel({ passed: cells(), failed: 0 });
} finally {
  broker.close();
  exchange.close();
  rmSync(root, { recursive: true, force: true });
}
