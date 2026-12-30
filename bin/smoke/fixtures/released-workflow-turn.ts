import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { RunStatusView } from "@cotal-ai/core";
import { startMockProvider } from "../../../packages/workspace/smoke/live-conformance/mock-provider.js";

const exec = promisify(execFile);

export function installedManagerEntry(pid: number, root: string): string {
  const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
  const file = argv.find(arg => isAbsolute(arg) && arg.startsWith(`${root}${sep}`) &&
    (arg.endsWith("/dist/cotal.js") || /\/(?:manager|daemon)-[a-f0-9]+\.mjs$/.test(arg)));
  assert.ok(file, "the released Manager must be running from this fixture's isolated install or retained copy");
  const entry = file.endsWith("/dist/cotal.js") ? file : join(dirname(file), "runtime", "dist", "cotal.js");
  assert.ok(realpathSync(entry).startsWith(`${root}${sep}`), "the Manager runtime must stay inside the fixture");
  return entry;
}

export async function fixtureOpenCodeBinary(home: string): Promise<string> {
  const binary = realpathSync(process.env.SMOKE_OPENCODE_BIN ?? join(userInfo().homedir, ".opencode/bin/opencode"));
  assert.match((await exec(binary, ["--version"])).stdout.trim(), /^(opencode )?v?2\.4\.3$/);
  const harnessBin = join(home, ".opencode", "bin");
  mkdirSync(harnessBin, { recursive: true, mode: 0o700 });
  symlinkSync(binary, join(harnessBin, "opencode"));
  return binary;
}

export function writeWakeProviderConfig(root: string, url: string) {
  const model = "mock/rollback-control";
  writeFileSync(join(root, "opencode.json"), JSON.stringify({ autoupdate: false, model, small_model: model, enabled_providers: ["mock"],
    provider: { mock: { npm: "@ai-sdk/openai-compatible", name: "Fixture", options: { baseURL: url, apiKey: "fixture-only" },
      models: { "rollback-control": { name: "Fixture", tool_call: true, limit: { context: 65536, output: 2048 } } } } },
  }), { flag: "wx" });
  return model;
}

/** Prove ordinary turn delivery through the stock released Manager before testing rollback. */
export async function proveReleasedWorkflowTurn(options: {
  home: string; root: string; workspace: string; space: string; env: NodeJS.ProcessEnv; cli: string; version: string;
  installedEntry: string;
  start: () => Promise<{ instanceId?: string; managerVersion?: string; pid?: number }>;
}): Promise<void> {
  const { home, root, workspace, space, env, cli, version, start } = options;
  const persona = "rollback_control";
  await fixtureOpenCodeBinary(home);
  const provider = await startMockProvider(["rollback-control"]);
  try {
    const model = writeWakeProviderConfig(root, provider.url);
    const config = join(env.XDG_CONFIG_HOME!, "cotal", "config.json");
    mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
    writeFileSync(config, JSON.stringify({ connectors: { opencode: { managerHost: { workspace, space, settings: {
      headless: true, model, directories: [root], mode: "private",
    } } } } }), { flag: "wx", mode: 0o600 });
    const hosted = await start();
    assert.equal(hosted.managerVersion, version);
    assert.ok(hosted.pid && hosted.instanceId);
    const runningEntry = installedManagerEntry(hosted.pid, root);
    for (const file of ["cotal.js", "cotal-program.js"])
      assert.ok(readFileSync(join(dirname(runningEntry), file)).equals(readFileSync(join(dirname(options.installedEntry), file))), `the running ${file} must match the verified archive`);
    const personas = join(workspace, ".cotal", "agents");
    mkdirSync(personas, { recursive: true });
    writeFileSync(join(personas, `${persona}.md`), `---\nname: ${persona}\nagent: opencode\nmodel: ${model}\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nFinish the disposable workflow turn.\n`, { flag: "wx" });
    const source = join(root, "rollback-control.cotal.js");
    writeFileSync(source, `const seat = await spawn(${JSON.stringify(persona)}, { cwd: ${JSON.stringify(root)}, placement: { endpoint: "manager", instanceId: ${JSON.stringify(hosted.instanceId)} }, events: false });\nawait turn(seat, { name: "old-manager-control", deadline: "45s" });\n`);
    const run = async (...args: string[]) => JSON.parse((await exec(cli, ["run", ...args, "--space", space, "--on", hosted.instanceId!, "--json"], { cwd: root, env, timeout: 55_000 })).stdout);
    const started = (await run("start", "--file", source)).result.result.runId as string;
    assert.match(started, /^run-[a-f0-9]{32}$/);
    for (const until = Date.now() + 85_000; ;) {
      const view = (await run("show", started)).result.view as RunStatusView;
      if (view.status?.state === "completed") {
        assert.ok(view.journal.some(row => row.kind === "step" && row.step === "/turn:old-manager-control#0" && row.status === "ok"));
        assert.equal(provider.requests().filter(request => request.last.includes("/turn:old-manager-control#0")).length, 1);
        console.log(`PASS released Manager ${version} (${hosted.pid}, ${hosted.instanceId}) served and settled one real OpenCode turn (${started})`);
        return;
      }
      assert.notEqual(view.status?.state, "failed", JSON.stringify(view));
      assert.ok(Date.now() < until, `released Manager did not settle the control turn: ${JSON.stringify(view)}`);
      await delay(500);
    }
  } finally { await provider.close(); }
}
