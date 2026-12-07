/** The service-hosted Windows Manager, against the real process table and real Windows paths. Run only on a Windows runner:
 * the "Native cell" workflow runs one smoke file on windows-latest and windows-2022, with the suite path as its input.
 *
 * It shows what update-remote-custody-win32-hosted.smoke.ts cannot: the launcher and custodian command lines as real `node.exe`
 * processes with backslash paths, the drive letter written in the other case, and Windows path resolution of the launcher's entry.
 * It starts no Manager and no service; the processes only carry the command line the service writes.
 *
 * Evidence lines are `NATIVE-EVIDENCE {json}`. They hold process names, process ids and verdicts, never a command line.
 */
import rawAssert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countedAssert, emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform !== "win32") skipSuite("Windows process listing; run on a Windows runner");
const counted = countedAssert(rawAssert);
const assert: typeof rawAssert = counted.assert;
const cells = counted.cells;
const evidence = (record: Record<string, unknown>): void => console.log(`NATIVE-EVIDENCE ${JSON.stringify(record)}`);

const { supervisorMayServe } = await import("../src/lib/manager-proc.js");

const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-update-hosted-native-")));
const space = `update-hosted-native-${process.pid}`;
const idle = "setInterval(() => {}, 1 << 30)";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const procs: ChildProcess[] = [];

function installation(name: string): string {
  const base = join(root, name, "node_modules", "cotal-ai");
  mkdirSync(join(base, "dist", "daemon"), { recursive: true });
  writeFileSync(join(base, "package.json"), JSON.stringify({ name: "cotal-ai", bin: { cotal: "./dist/cotal.js" } }));
  writeFileSync(join(base, "dist", "cotal.js"), "\n");
  writeFileSync(join(base, "dist", "daemon", "manager-custodian-start-win32.js"), "\n");
  return realpathSync(join(base, "dist", "cotal.js"));
}
function launcherText(logicalEntry: string, home: string, loaded: string): string {
  const identity = { logicalEntry, launchEntry: logicalEntry, loadedEntry: loaded, hostedManagerHome: home };
  return `Object.defineProperty(globalThis, Symbol.for('cotal.execution.identity'), {value:Object.freeze(${JSON.stringify(identity)})});\n` +
    `Object.defineProperty(globalThis, Symbol.for('cotal.execution.started'), {value:true});\nprocess.argv[1] = ${JSON.stringify(loaded)};\n` +
    `await import('./runtime/dist/cotal-program.js');\n`;
}
/** A launcher under `<home>\daemon\mr\<24 hex>\` named by the hash of its own text, as the daemon writes it. */
function launcher(home: string, logicalEntry: string, edit?: (text: string) => string): string {
  const folder = sha(launcherText(logicalEntry, home, "x")).slice(0, 24);
  const retained = join(home, "daemon", "mr", folder);
  const text = launcherText(logicalEntry, home, join(retained, "runtime", "dist", "cotal.js"));
  mkdirSync(retained, { recursive: true });
  const file = join(retained, `manager-${sha(text).slice(0, 24)}.mjs`);
  writeFileSync(file, edit ? edit(text) : text);
  return file;
}
/** A real `node.exe` whose command line carries `words`, listed by the real process table. */
async function carry(...words: string[]): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", idle, ...words], { stdio: "ignore", windowsHide: true });
  procs.push(child);
  await once(child, "spawn");
  return child;
}
async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, "exit"); }
  procs.splice(procs.indexOf(child), 1);
}
function verdict(forSpace: string, entry: string): string {
  try { return String(supervisorMayServe(forSpace, entry)); }
  catch (error) { return `refused: ${error instanceof Error ? error.message : String(error)}`; }
}
const otherCase = (path: string) => path.replace(/^[a-z]:/i, drive => drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase());

try {
  const entry = installation("this-install"), other = installation("other-install");
  const home = join(root, "home-a"), otherHome = join(root, "home-b");
  mkdirSync(home, { recursive: true });
  mkdirSync(otherHome, { recursive: true });
  const hosted = (script: string, forSpace: string, folder: string) => [script, "__machine-manager", "--space", forSpace, "--runtime", "pty", "--console-port", "0", "--session-directory", folder];

  // 1. A launcher this installation's daemon wrote, in this home and in another, listed by the real process table.
  for (const [cell, folder] of [["launcher-this-home", home], ["launcher-other-home", otherHome]] as const) {
    const child = await carry(...hosted(launcher(folder, entry), space, folder));
    evidence({ cell, pid: child.pid, name: "node.exe", verdict: verdict(space, entry) });
    assert.equal(verdict(space, entry), "true", `${cell}: a hosted Manager whose launcher names this installation may hold custody`);
    assert.equal(verdict(`${space}-other`, entry), "false", `${cell}: and holds none for another space`);
    await stop(child);
  }

  // 2. The entry written with the other drive-letter case is the same file on Windows.
  {
    const child = await carry(...hosted(launcher(home, otherCase(entry)), space, home));
    evidence({ cell: "launcher-entry-other-drive-case", pid: child.pid, name: "node.exe", verdict: verdict(space, entry) });
    assert.equal(verdict(space, entry), "true", "the same installation written with the other drive-letter case is still this installation");
    await stop(child);
  }

  // 3. A launcher that names another installation is no custody here.
  {
    const child = await carry(...hosted(launcher(home, other), space, home));
    evidence({ cell: "launcher-other-install", pid: child.pid, name: "node.exe", verdict: verdict(space, entry) });
    assert.equal(verdict(space, entry), "false", "a hosted Manager that loaded another installation is no custody of this one");
    await stop(child);
  }

  // 4. A launcher edited after the daemon wrote it refuses and names the process.
  {
    const child = await carry(...hosted(launcher(home, entry, text => text.replace("cotal-program.js", "other.js")), space, home));
    const seen = verdict(space, entry);
    evidence({ cell: "launcher-edited", pid: child.pid, name: "node.exe", verdict: seen.startsWith("refused: ") ? "refused" : seen });
    assert.ok(seen.startsWith("refused: ") && seen.includes(`Windows process ${child.pid}`), `an edited launcher refuses and names the process: ${seen}`);
    await stop(child);
  }

  // 5. The custodian start command, before the Manager exists, of this installation and of another.
  {
    const own = join(entry, "..", "daemon", "manager-custodian-start-win32.js");
    const foreign = join(other, "..", "daemon", "manager-custodian-start-win32.js");
    const receipt = join(home, "daemon", "space.aabbcc", "manager-task.json");
    const child = await carry(own, receipt, "cotal-manager-aaaa-bbbb");
    evidence({ cell: "custodian-this-install", pid: child.pid, name: "node.exe", verdict: verdict(space, entry) });
    assert.equal(verdict(space, entry), "true", "a custodian of this installation counts before its Manager exists");
    assert.equal(verdict(`${space}-other`, entry), "true", "for any space, since its command line names none");
    await stop(child);
    const elsewhere = await carry(foreign, receipt, "cotal-manager-cccc-dddd");
    evidence({ cell: "custodian-other-install", pid: elsewhere.pid, name: "node.exe", verdict: verdict(space, entry) });
    assert.equal(verdict(space, entry), "false", "a custodian of another installation is no custody here");
    await stop(elsewhere);
  }

  assert.equal(verdict(space, entry), "false", "once the processes exit, nothing may serve the space");
  console.log(`update-remote-custody-win32-hosted-native: ok (${cells()} checks)`);
  emitSentinel({ passed: cells(), failed: 0 });
} finally {
  for (const child of procs) child.kill();
  rmSync(root, { recursive: true, force: true });
}
