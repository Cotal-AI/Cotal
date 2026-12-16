/** Inspect the exact installed Hermes source without opening a session database. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startMockProvider } from "../../../packages/workspace/smoke/live-conformance/mock-provider.js";

const root = mkdtempSync(join(tmpdir(), "hermes-rename-fence-"));
const mock = await startMockProvider(["mock-model"]);
try {
  const home = join(root, "hermes");
  mkdirSync(home);
  const env = {
    PATH: process.env.PATH, HOME: root, HERMES_HOME: home,
    XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"),
    XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), UV_CACHE_DIR: join(root, "uv"),
    HERMES_INFERENCE_PROVIDER: "custom", CUSTOM_BASE_URL: mock.url, CUSTOM_API_KEY: "fixture-only",
  };
  writeFileSync(join(home, "config.yaml"), JSON.stringify({ model: { default: "mock-model", provider: "custom", base_url: mock.url } }));
  writeFileSync(join(root, "pyproject.toml"), `[project]\nname = "hermes-rename-fence"\nversion = "0.0.0"\nrequires-python = ">=3.11"\ndependencies = ["hermes-agent==0.19.0"]\n[tool.uv]\npackage = false\n`);
  const run = (args: string[]) => spawnSync("uv", args, { cwd: root, env, encoding: "utf8", timeout: 180_000 });
  const installed = run(["sync", "--quiet", "--project", root]);
  if (installed.status !== 0) throw new Error("pinned Hermes install failed");
  const script = fileURLToPath(new URL("./rename-fence.probe.py", import.meta.url));
  const probe = run(["run", "--quiet", "--no-sync", "--project", root, "python", script]);
  const checks = ["exact Hermes distribution", "title setter has no revision predicate", "gateway title calls the unfenced setter",
    "independent title writer calls the unfenced setter", "async database door offloads the write"];
  const lines = new Set(probe.stdout?.split(/\r?\n/) ?? []);
  let passed = 0;
  for (const check of checks) {
    const ok = lines.has(`${check}: passed`);
    console.log(`${check}: ${ok ? "passed" : "not proven"}`);
    if (ok) passed++;
  }
  const absent = probe.status === 0 && passed === checks.length;
  console.log(`rename fence: ${absent ? "absent" : "inconclusive"}`);
  console.log(`COTAL_SMOKE_SENTINEL cells=${checks.length} passed=${passed} failed=${checks.length - passed}`);
  if (!absent) process.exitCode = 1;
} finally {
  await mock.close();
  rmSync(root, { recursive: true, force: true });
}
