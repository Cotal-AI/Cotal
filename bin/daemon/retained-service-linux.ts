/** The systemd half of a service move that keeps its hosted Managers. */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { homeCotalDir, readLocalRecordSource } from "@cotal-ai/workspace";
import { checkDir, daemonUserServiceEnv } from "./endpoint.js";
import { renderDaemonUnit, type UnitReceipt } from "./install.js";
import { assertSystemdSource, submitSystemdUnitControl } from "./install-cli-helpers.js";
import { recordedSystemdArgv } from "./install-identity.js";
import { assertLinuxRecordedUnit } from "./install-linux-autostart.js";
import { observeSystemdRepairUnit, reloadRecoveredSystemdSource } from "./install-linux-repair.js";
import { nativeRun } from "./install-native-run.js";
import type { MoveHost } from "./retained-service-host.js";
import { linuxServiceNodePath, retainLinuxServiceNode } from "./service-node.js";

/** Any reload of the user manager clears ExecStart's last PID, so the process and its invocation identify the run. */
const observe = (receipt: UnitReceipt, source: string) => observeSystemdRepairUnit(nativeRun, receipt, source, undefined, "lifetime");

/** A rolling daemon's process has exec'd into its protected, content-addressed launcher. */
function liveProgramMatches(pid: number, argv: readonly string[], entry: string, home: string): boolean {
  try {
    const [node, ...args] = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    if (!node) return false;
    args.pop(); // /proc's trailing NUL
    const daemon = args.length - (argv.at(-2) === "--daemon-home" ? 4 : 2);
    if (daemon < 1 || JSON.stringify(args.slice(daemon)) !== JSON.stringify(argv.slice(daemon + 1))) return false;
    const launcher = args[daemon - 1]!;
    const running = statSync(`/proc/${pid}/exe`), named = statSync(node);
    if (running.dev !== named.dev || running.ino !== named.ino) return false;
    if (realpathSync(launcher) === realpathSync(entry)) return realpathSync(node) === realpathSync(argv[0]!);
    const root = dirname(launcher), store = join(home, "daemon", "daemon-runtimes");
    const match = /^daemon-([a-f0-9]{64})\.mjs$/.exec(basename(launcher));
    if (!match || dirname(root) !== store || !/^[a-f0-9]{64}$/.test(basename(root)) || node !== join(root, "cotal-node")) return false;
    for (const dir of [home, dirname(store), store, root]) checkDir(dir);
    const stat = statSync(launcher);
    if (realpathSync(launcher) !== launcher || realpathSync(node) !== node || stat.uid !== process.geteuid!() || (stat.mode & 0o077) !== 0 || !stat.isFile() || stat.size > 64 * 1024) return false;
    const bytes = readLocalRecordSource(launcher, 64 * 1024, true)?.toString("utf8");
    if (bytes === undefined || createHash("sha256").update(bytes).digest("hex") !== match[1]) return false;
    const header = /^Object\.defineProperty\(globalThis, Symbol\.for\('cotal\.execution\.identity'\), \{value:Object\.freeze\(([^\n]+)\)\}\);\n/.exec(bytes);
    const identity = header ? JSON.parse(header[1]!) : undefined;
    return identity?.logicalEntry === entry && identity.daemonRuntimeHome === home && identity.daemonRuntimeNode === argv[0];
  } catch { return false; }
}

export const linuxMoveHost: MoveHost = {
  mechanism: "systemd-user",
  render(paths, home, receipt) {
    const node = linuxServiceNodePath(paths.state);
    retainLinuxServiceNode(paths.state, node);
    const rendered = renderDaemonUnit(dirname(receipt.unitPath), home, undefined, node);
    if (rendered.unit !== receipt.unit || rendered.unitPath !== receipt.unitPath) throw new Error("The new background service definition names a different service.");
    return rendered.bytes;
  },
  assertRecorded: assertLinuxRecordedUnit,
  assertSource: assertSystemdSource,
  running(receipt, source, owner) {
    const native = observe(receipt, source);
    return native.pid === owner.pid ? { id: native.invocation } : undefined;
  },
  publish: receipt => reloadRecoveredSystemdSource(receipt),
  undisturbed(receipt, source, owner, run) { return this.running(receipt, source, owner)?.id === run.id; },
  async end(commit, sent) { await commit(sent); return true; },
  async start() { /* Restart=always starts the new definition once the service has closed. */ },
  async clear() { return true; },
  async restart(paths, home, receipt, source) {
    assertLinuxRecordedUnit(paths, home, receipt);
    const native = observeSystemdRepairUnit(nativeRun, receipt, source);
    if (!native.settled) return;
    const env = daemonUserServiceEnv();
    const state = nativeRun("systemctl", ["--user", "show", "--property=ActiveState", "--value", receipt.unit], env, 3000);
    if (state.status !== 0 || state.stdout.trim() !== "failed") return;
    if (nativeRun("systemctl", ["--user", "reset-failed", receipt.unit], env, 3000).status !== 0) return;
    submitSystemdUnitControl("start", receipt.unit, env);
  },
  // Reload can reset ExecStart's last executed PID. MainPID, the verified endpoint,
  // and the live executable/launcher independently identify the running program.
  runsRecorded(_paths, home, receipt, source, owner) {
    const argv = recordedSystemdArgv(source), entry = argv[argv.length - (home === undefined ? 3 : 5)];
    return this.running(receipt, source, owner) !== undefined && !!entry && liveProgramMatches(owner.pid, argv, entry, home ?? homeCotalDir());
  },
};
