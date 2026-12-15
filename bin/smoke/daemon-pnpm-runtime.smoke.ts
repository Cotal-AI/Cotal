import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") skipSuite("daemon pnpm runtime: Linux retention required");
const repo = fileURLToPath(new URL("../../", import.meta.url));
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dpr-")));
const home = join(root, "home"), pnpm = join(root, "pnpm"), bin = join(pnpm, "bin");
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: join(root, "config"), PNPM_HOME: pnpm,
  PATH: `${bin}:${pnpm}:${process.env.PATH}`, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" };

async function retain(source: string, logicalEntry: string, daemon: boolean, retainedPnpmRoot?: string): Promise<string> {
  const worker = new Worker(new URL("../dist/daemon/manager-runtime-worker.js", import.meta.url), {
    workerData: { home, source, logicalEntry, retainedPnpmRoot, ...(daemon ? { daemonRuntimeNode: process.execPath } : {}) }, execArgv: [],
  });
  const [launcher] = await once(worker, "message") as [string];
  return launcher;
}

try {
  for (const directory of [home, join(home, "daemon"), pnpm]) mkdirSync(directory, { mode: 0o700 });
  const install = spawnSync("pnpm", ["add", "--global", "cotal-ai@0.195.0", "--ignore-scripts"], { cwd: root, env, encoding: "utf8", timeout: 120_000 });
  assert.equal(install.status, 0, install.error?.message ?? install.stdout + install.stderr);
  const modern = existsSync(join(pnpm, "global/v11"));
  const globalRoot = join(pnpm, "global", modern ? "v11" : "5");
  const project = existsSync(join(globalRoot, "node_modules/cotal-ai")) ? globalRoot : join(globalRoot, readdirSync(globalRoot)[0]!);
  const source = realpathSync(join(project, "node_modules/cotal-ai"));
  const entry = join(source, "dist/cotal.js");
  // Keep pnpm's real dependency links; use this build's CLI and identity reader in the retained copy.
  cpSync(join(repo, "bin/dist"), join(source, "dist"), { recursive: true });
  const workspaceLink = join(dirname(source), "@cotal-ai/workspace");
  const workspace = realpathSync(workspaceLink);
  cpSync(join(repo, "packages/workspace/dist/execution-identity.js"), join(workspace, "dist/execution-identity.js"));
  const daemon = await retain(source, entry, true);
  const manager = await retain(source, entry, false);
  const original = readlinkSync(workspaceLink);
  unlinkSync(workspaceLink);
  await assert.rejects(retain(source, entry, true), /pnpm runtime is missing its @cotal-ai\/workspace binding/);
  symlinkSync(home, workspaceLink);
  await assert.rejects(retain(source, entry, true), /pnpm runtime link escapes its virtual store: .*@cotal-ai\/workspace/);
  unlinkSync(workspaceLink);
  symlinkSync(original, workspaceLink);
  renameSync(pnpm, join(root, "pnpm-hidden"));
  const runtime = join(dirname(daemon), "runtime");
  const virtual = modern ? join(pnpm, "store/v11/links") : join(globalRoot, ".pnpm");
  const instance = join(runtime, relative(virtual, source));
  assert.equal(await retain(instance, entry, true, runtime), daemon, "the first worker reuses its owner's verified private runtime");
  for (const launcher of [daemon, manager]) {
    const retained = spawnSync(join(dirname(launcher), "cotal-node"), [launcher, "--version"], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    assert.equal(retained.status, 0, retained.error?.message ?? retained.stdout + retained.stderr);
    assert.match(retained.stdout, /^cotal-ai 0\.195\.0\s*$/);
  }
  appendFileSync(join(instance, "dist/cotal.js"), "\n// changed after retention\n");
  await assert.rejects(retain(instance, entry, true, runtime), /differs from its verified inventory/);
  console.log("PASS retained pnpm daemon and Manager launchers run after the installed store is moved away and retention refuses an escaping link");
} finally { rmSync(root, { recursive: true, force: true }); }
