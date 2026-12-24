/** A disposable Cotal home with an installed CLI and older connector sets, inside a private PID namespace. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { SEEDED_EXTENSIONS } from "@cotal-ai/workspace";

/** A private PID namespace shows the cell only its own processes, so the scan time is the cell's load and nothing else. */
export function runInNamespace(suite: string): void {
  const args = ["--user", "--map-auto", "--map-root-user", "--mount", "--pid", "--fork", "--kill-child"];
  const probe = spawnSync("unshare", [...args, "--mount-proc", "true"], { encoding: "utf8", timeout: 5000 });
  if (probe.status !== 0) skipSuite(`user and PID namespaces unavailable: ${(probe.error?.message ?? probe.stderr).replace(/\s+/g, " ").trim()}`);
  const jail = mkdtempSync(join(tmpdir(), "busy-cleanup-namespace-"));
  try {
    const repo = realpathSync.native(join(import.meta.dirname, "../../../.."));
    const script = join(import.meta.dirname, "connector-retention-namespace.sh");
    const result = spawnSync("unshare", [...args, "/bin/bash", script, repo, jail, process.execPath, suite],
      { encoding: "utf8", timeout: 900_000, maxBuffer: 64 * 1024 * 1024 });
    for (const line of result.stdout.split("\n")) if (line && !line.startsWith("COTAL_SMOKE_SENTINEL")) console.log(line);
    if (result.stderr.trim()) console.error(result.stderr.trim());
    const counts = /^COTAL_SMOKE_SENTINEL cells=\d+ passed=(\d+) failed=(\d+)$/m.exec(result.stdout);
    assert.ok(counts, `the namespaced run printed no cell counts (exit ${result.status}${result.error ? `, ${result.error.message}` : ""})`);
    const passed = Number(counts[1]), failed = Number(counts[2]);
    emitSentinel({ passed, failed });
    if (failed || result.status !== 0) process.exitCode = 1;
  } finally { rmSync(jail, { recursive: true, force: true }); }
}

export const keptLine = (output: string, setVersion: string, reason: string) =>
  assert.ok(new RegExp(`Connector set ${setVersion.replace(/\./g, "\\.")} kept\\b[^\\n]*: ${reason}\\.`).test(output), `no "${reason}" line for ${setVersion}:\n${output}`);

export function createCleanupHome() {
  const repo = join(import.meta.dirname, "../../../..");
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "busy-cleanup-")));
  const home = join(sandbox, "home"), config = join(home, "config"), baseConfig = join(home, "baseline-config"), run = join(home, "run");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
  Object.assign(env, { HOME: home, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: run, COTAL_HOME: join(home, ".cotal"), DO_NOT_TRACK: "1", COTAL_NO_UPDATE_CHECK: "1", COTAL_SKIP_CONNECTOR_SEED: "1" });
  mkdirSync(run, { recursive: true, mode: 0o700 });
  const cli = join(sandbox, "current/lib/node_modules/cotal-ai/dist/cotal.js");
  const meta = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8"));
  const version = meta.version as string;
  const workspace = pathToFileURL(join(repo, "packages/workspace/dist/index.js")).href;
  const json = (path: string, value: unknown) => writeFileSync(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  const setsOf = (configHome: string) => join(configHome, "cotal/installs", createHash("sha256").update(cli).digest("hex"), "sets");
  const sets = setsOf(config);

  /** Run the installed CLI. `automatic` lets the command run its own connector seed first, as an ordinary command does. */
  function invoke(args: string[], { automatic = false, configHome = config } = {}) {
    const started = performance.now();
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: sandbox, env: { ...env, XDG_CONFIG_HOME: configHome, COTAL_SKIP_CONNECTOR_SEED: automatic ? undefined : "1" }, encoding: "utf8", timeout: 300_000 });
    return { ...result, ms: performance.now() - started };
  }
  /** The cleanup `cotal update` runs once the new version is committed (bin/daemon/update-entry.ts), with no Manager or daemon running. */
  function updateCleanup() {
    const script = `Object.defineProperty(globalThis,Symbol.for('cotal.execution.identity'),{value:Object.freeze({logicalEntry:${JSON.stringify(cli)},loadedEntry:${JSON.stringify(cli)}})});
const {pruneRetainedConnectorConfig}=await import(${JSON.stringify(workspace)});
pruneRetainedConnectorConfig([],true,${JSON.stringify(version)});`;
    return spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: sandbox, env, encoding: "utf8", timeout: 300_000 });
  }
  function install(): void {
    const pkg = dirname(dirname(cli));
    mkdirSync(pkg, { recursive: true, mode: 0o700 });
    json(join(pkg, "package.json"), meta);
    symlinkSync(join(repo, "bin/node_modules"), join(pkg, "node_modules"), "dir");
    cpSync(join(repo, "bin/dist"), dirname(cli), { recursive: true });
  }
  /** A set as releases since the durable reservation write it: marked, with no seat holder unless one is added. */
  function retained(setVersion: string, { selected = false, setsDir = sets } = {}): string {
    const path = join(setsDir, setVersion), root = join(path, "cotal"), seed = join(root, "seed");
    mkdirSync(seed, { recursive: true, mode: 0o700 });
    mkdirSync(join(path, "holders"), { recursive: true, mode: 0o700 });
    json(join(path, "holders-v1.json"), { v: 1 });
    json(join(seed, "authority.json"), { everSeeded: Object.keys(SEEDED_EXTENSIONS) });
    json(join(seed, "witness.json"), { initialized: true, firstGeneration: setVersion });
    writeFileSync(join(seed, "payload"), Buffer.alloc(1024 * 1024, 1));
    json(join(seed, "stamp.json"), { generation: setVersion });
    json(join(path, "selection.json"), { v: 1, entry: cli, version: setVersion, root });
    if (selected) json(join(setsDir, "current.json"), { v: 1, entry: cli, version: setVersion, root });
    return path;
  }
  /** An older stamp on the selected copy makes the next automatic seed reconcile instead of returning at once. */
  function staleStamp(setsDir: string): void {
    const root = JSON.parse(readFileSync(join(setsDir, version, "selection.json"), "utf8")).root as string;
    json(join(root, "seed/stamp.json"), { generation: "0.0.1" });
  }

  return { sandbox, env, config, baseConfig, cli, version, workspace, setsOf, sets, invoke, updateCleanup, install, retained, staleStamp, json };
}
