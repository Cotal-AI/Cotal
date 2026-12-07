/** The Manager the machine service hosts on Windows does not run `dist\cotal.js`. Its command line holds a launcher the daemon wrote
 * under its own runtime store, `<home>\daemon\mr\<24 hex>\manager-<24 hex>.mjs`, and the custodian task that starts it runs
 * `daemon\manager-custodian-start-win32.js`. The custody check has to say which installation such a command line belongs to from
 * what the launcher says, and has to count a custodian that has started and not yet launched a Manager.
 *
 * This runs the real Windows listing code with the platform set to win32 and a stand-in `powershell.exe` that prints a chosen
 * process list, as update-remote-custody-win32.smoke.ts does, but with the command lines the service really writes and with launcher
 * files on disk named by the hash of their own text. It starts no Manager and reaches no registry.
 * What it does not show: Windows path handling (case of the drive letter, short names, `\\?\` prefixes, backslashes), which the
 * native suite covers. Run: pnpm smoke:update-remote-custody-win32-hosted
 */
import rawAssert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";

const counted = countedAssert(rawAssert);
const assert: typeof rawAssert = counted.assert;
const cells = counted.cells;

const root = mkdtempSync(join(tmpdir(), "cotal-update-hosted-win32-"));
const system = join(root, "windows");
const shellDir = join(system, "System32", "WindowsPowerShell", "v1.0");
mkdirSync(shellDir, { recursive: true });
writeFileSync(join(shellDir, "powershell.exe"), '#!/bin/sh\n[ -f "$COTAL_FAKE_PS_LISTING" ] || exit 3\ncat "$COTAL_FAKE_PS_LISTING"\n', { mode: 0o700 });
chmodSync(join(shellDir, "powershell.exe"), 0o700);
process.env.SystemRoot = system;
process.env.DO_NOT_TRACK = "1";

const { supervisorMayServe } = await import("../src/lib/manager-proc.js");

const space = `hosted-win32-${process.pid}`;
/** A CLI installation on disk: a package that declares the `cotal` bin and its entry. */
function installation(name: string): string {
  const base = join(root, name, "node_modules", "cotal-ai");
  mkdirSync(join(base, "dist"), { recursive: true });
  writeFileSync(join(base, "package.json"), JSON.stringify({ name: "cotal-ai", bin: { cotal: "./dist/cotal.js" } }));
  const entry = join(base, "dist", "cotal.js");
  writeFileSync(entry, "\n");
  return realpathSync(entry);
}

const thisEntry = installation("this-install");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** The launcher text exactly as the daemon's runtime worker builds it for a Windows hosted Manager. */
function launcherText(logicalEntry: string, home: string, loaded: string): string {
  const identity = { logicalEntry, launchEntry: logicalEntry, loadedEntry: loaded, hostedManagerHome: home };
  return `Object.defineProperty(globalThis, Symbol.for('cotal.execution.identity'), {value:Object.freeze(${JSON.stringify(identity)})});\n` +
    `Object.defineProperty(globalThis, Symbol.for('cotal.execution.started'), {value:true});\nprocess.argv[1] = ${JSON.stringify(loaded)};\n` +
    `await import('./runtime/dist/cotal-program.js');\n`;
}

/** Write a retained launcher under `<home>\\daemon\\mr\\<24 hex>\\` named by the hash of its own text, as the daemon does. */
function retainedLauncher(home: string, logicalEntry: string, edit?: (text: string) => string, name?: (hash: string) => string): { script: string; node: string } {
  const probe = launcherText(logicalEntry, home, "x");
  const folder = sha(probe).slice(0, 24);
  const retained = join(home, "daemon", "mr", folder);
  const loaded = join(retained, "runtime", "dist", "cotal.js");
  const text = launcherText(logicalEntry, home, loaded);
  const hash = sha(text).slice(0, 24);
  mkdirSync(retained, { recursive: true });
  const script = join(retained, name ? name(hash) : `manager-${hash}.mjs`);
  writeFileSync(script, edit ? edit(text) : text);
  const node = join(retained, "node.exe");
  writeFileSync(node, "");
  return { script, node };
}

const listed = (rows: { pid: number; name: string; command: string | null }[]): string => {
  const file = join(root, `listing-${rows.length}-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(file, JSON.stringify([{ ProcessId: process.pid, Name: "node.exe", CommandLine: `"${process.execPath}" "${thisEntry}" update --self` },
    ...rows.map(row => ({ ProcessId: row.pid, Name: row.name, CommandLine: row.command }))]));
  return file;
};
const quoted = (...words: string[]) => words.map(word => `"${word}"`).join(" ");
const hostedLine = (node: string, script: string, forSpace: string, home: string) =>
  `${quoted(node, script)} __machine-manager --space ${forSpace} --runtime pty --console-port 0 --session-directory ${quoted(home)} --expected-connector-generation 9.9.9`;

/** The verdict `supervisorMayServe` gives for `file`'s process list, or the refusal it throws, with the platform reported as Windows. */
function verdict(file: string, forSpace = space): string {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const getuid = Object.getOwnPropertyDescriptor(process, "getuid");
  process.env.COTAL_FAKE_PS_LISTING = file;
  Object.defineProperty(process, "platform", { value: "win32" });
  Object.defineProperty(process, "getuid", { value: undefined, configurable: true });
  try { return String(supervisorMayServe(forSpace, thisEntry)); }
  catch (error) { return `refused: ${error instanceof Error ? error.message : String(error)}`; }
  finally {
    Object.defineProperty(process, "platform", platform);
    if (getuid) Object.defineProperty(process, "getuid", getuid); else delete (process as { getuid?: unknown }).getuid;
  }
}

try {
  const home = join(root, "home-a"), otherHome = join(root, "home-b");
  mkdirSync(home, { recursive: true });
  mkdirSync(otherHome, { recursive: true });
  const anotherEntry = installation("other-install");

  // 1. A Manager the machine service hosts, from a launcher this installation's daemon wrote under the current home.
  {
    const { script, node } = retainedLauncher(home, thisEntry);
    const file = listed([{ pid: 5100, name: "node.exe", command: hostedLine(node, script, space, home) }]);
    assert.equal(verdict(file), "true", "a hosted Manager whose launcher names this installation may hold custody of its space");
    assert.equal(verdict(file, `${space}-other`), "false", "and holds none for another space");
  }

  // 2. The same launcher under another service home still names this installation, so it is custody of this installation.
  {
    const { script, node } = retainedLauncher(otherHome, thisEntry);
    const file = listed([{ pid: 5200, name: "node.exe", command: hostedLine(node, script, space, otherHome) }]);
    assert.equal(verdict(file), "true", "the identity inside the launcher says which installation it belongs to, not the folder it sits in");
  }

  // 3. A launcher that names another installation's entry is another installation's Manager.
  {
    const { script, node } = retainedLauncher(home, anotherEntry);
    const file = listed([{ pid: 5300, name: "node.exe", command: hostedLine(node, script, space, home) }]);
    assert.equal(verdict(file), "false", "a hosted Manager that loaded another installation is no custody of this one, in any home");
    const elsewhere = retainedLauncher(otherHome, anotherEntry);
    assert.equal(verdict(listed([{ pid: 5301, name: "node.exe", command: hostedLine(elsewhere.node, elsewhere.script, space, otherHome) }])), "false", "in another home too");
  }

  // 4. A launcher the daemon did not leave as it wrote it refuses, naming the process, and is never read as no custody.
  {
    const edited = retainedLauncher(home, thisEntry, text => text.replace("'./runtime/dist/cotal-program.js'", "'./runtime/dist/other.js'"));
    const a = verdict(listed([{ pid: 5400, name: "node.exe", command: hostedLine(edited.node, edited.script, space, home) }]));
    assert.ok(a.startsWith("refused: ") && a.includes("Windows process 5400") && a.includes("no proven CLI entry"), `an edited launcher does not match its name and refuses: ${a}`);
    const renamed = retainedLauncher(home, thisEntry, undefined, () => `manager-${"0".repeat(24)}.mjs`);
    const b = verdict(listed([{ pid: 5401, name: "node.exe", command: hostedLine(renamed.node, renamed.script, space, home) }]));
    assert.ok(b.startsWith("refused: ") && b.includes("Windows process 5401"), `a launcher whose name is not the hash of its text refuses: ${b}`);
    const notAName = retainedLauncher(home, thisEntry, undefined, () => "manager-launcher.mjs");
    const c = verdict(listed([{ pid: 5402, name: "node.exe", command: hostedLine(notAName.node, notAName.script, space, home) }]));
    assert.ok(c.startsWith("refused: ") && c.includes("Windows process 5402"), `a script that is not named manager-<24 hex>.mjs refuses: ${c}`);
  }

  // 5. A shape this check does not know, an unreadable file and a missing file refuse.
  {
    const unknownShape = retainedLauncher(home, thisEntry, () => "export default 1;\n", () => `manager-${sha("export default 1;\n").slice(0, 24)}.mjs`);
    const a = verdict(listed([{ pid: 5500, name: "node.exe", command: hostedLine(unknownShape.node, unknownShape.script, space, home) }]));
    assert.ok(a.startsWith("refused: ") && a.includes("Windows process 5500"), `a launcher of a shape this check does not know refuses: ${a}`);
    const missing = join(home, "daemon", "mr", "f".repeat(24), `manager-${"f".repeat(24)}.mjs`);
    const b = verdict(listed([{ pid: 5501, name: "node.exe", command: hostedLine(join(home, "daemon", "mr", "f".repeat(24), "node.exe"), missing, space, home) }]));
    assert.ok(b.startsWith("refused: ") && b.includes("Windows process 5501"), `a launcher that cannot be read refuses: ${b}`);
  }

  // 6. A launcher that is not text of the daemon's own writing: a logicalEntry that is not a CLI entry is not proof of any installation.
  {
    const nonsense = retainedLauncher(home, join(root, "not-a-cli", "cotal.js"));
    const a = verdict(listed([{ pid: 5600, name: "node.exe", command: hostedLine(nonsense.node, nonsense.script, space, home) }]));
    assert.ok(a.startsWith("refused: ") && a.includes("Windows process 5600"), `an entry that is not a CLI entry proves nothing and refuses: ${a}`);
  }

  // 7. The custodian task that starts a hosted Manager, before the Manager exists. Its command line carries no space and no verb.
  {
    const receipt = join(home, "daemon", "space.aabbcc", "manager-task.json");
    const line = (script: string, unit: string) => quoted(process.execPath, script, receipt, unit);
    const beside = (entry: string) => {
      const script = join(entry, "..", "daemon", "manager-custodian-start-win32.js");
      mkdirSync(join(entry, "..", "daemon"), { recursive: true });
      writeFileSync(script, "\n");
      return script;
    };
    const own = beside(thisEntry);
    const a = verdict(listed([{ pid: 5700, name: "node.exe", command: line(own, "cotal-manager-aaaa-bbbb") }]));
    assert.equal(a, "true", "a custodian of this installation that has started and not yet launched its Manager counts");
    assert.equal(verdict(listed([{ pid: 5700, name: "node.exe", command: line(own, "cotal-manager-aaaa-bbbb") }]), `${space}-other`), "true", "for another space too, since its command line names none");
    const b = verdict(listed([{ pid: 5701, name: "node.exe", command: line(beside(anotherEntry), "cotal-manager-cccc-dddd") }]));
    assert.equal(b, "false", "a custodian of another installation is no custody here");
    const unattributed = join(root, "nowhere", "daemon", "manager-custodian-start-win32.js");
    const c = verdict(listed([{ pid: 5702, name: "node.exe", command: line(unattributed, "cotal-manager-eeee-ffff") }]));
    assert.ok(c.startsWith("refused: ") && c.includes("Windows process 5702"), `a custodian that cannot be attributed refuses: ${c}`);
    // Under the service the custodian sits in the retained runtime, beside the launcher of the Manager it will start.
    const retained = (target: string, where: string) => {
      const { script } = retainedLauncher(where, target);
      const dir = join(script, "..", "runtime", "dist", "daemon");
      mkdirSync(dir, { recursive: true });
      const custodian = join(dir, "manager-custodian-start-win32.js");
      writeFileSync(custodian, "\n");
      return custodian;
    };
    assert.equal(verdict(listed([{ pid: 5703, name: "node.exe", command: line(retained(thisEntry, home), "cotal-manager-1111-2222") }])), "true", "a retained custodian whose launcher names this installation counts");
    assert.equal(verdict(listed([{ pid: 5704, name: "node.exe", command: line(retained(anotherEntry, otherHome), "cotal-manager-3333-4444") }])), "false", "a retained custodian whose launcher names another installation does not");
  }

  // 8. The plain-entry cases of the earlier suite keep their answers with the same real command-line shape.
  {
    const plain = listed([{ pid: 5800, name: "node.exe", command: `${quoted(process.execPath, thisEntry)} __machine-manager --space ${space} --runtime pty --console-port 0` }]);
    assert.equal(verdict(plain), "true", "a hosted Manager started from the installed entry itself (an earlier release) still counts");
  }

  console.log(`update-remote-custody-win32-hosted: ok (${cells()} checks)`);
  emitSentinel({ passed: cells(), failed: 0 });
} finally {
  rmSync(root, { recursive: true, force: true });
}
