/** Inspect the released gateway CLI without opening any real profile or starting a gateway. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockProvider } from "../../../packages/workspace/smoke/live-conformance/mock-provider.js";

const VERSION = "0.19.0";
const root = mkdtempSync(join(tmpdir(), "hermes-attach-"));
const home = join(root, "hermes");
const mock = await startMockProvider(["mock-model"]);
try {
  mkdirSync(home);
  const env = {
    PATH: process.env.PATH,
    HOME: root, HERMES_HOME: home,
    XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"),
    XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"),
    UV_CACHE_DIR: join(root, "uv"), PIP_CONFIG_FILE: "/dev/null", PYTHONNOUSERSITE: "1",
    HERMES_INFERENCE_PROVIDER: "custom", CUSTOM_BASE_URL: mock.url, CUSTOM_API_KEY: "fixture-only",
  };
  writeFileSync(join(home, "config.yaml"), "model:\n  default: mock-model\n  provider: custom\n");
  const run = (bin: string, args: string[], timeout = 30_000) => spawnSync(bin, args, { cwd: root, env, encoding: "utf8", timeout });
  const uv = run("uv", ["--version"]).status === 0;
  const python = join(root, "venv", "bin", "python");
  if (!uv) {
    if (run("python3", ["-m", "venv", join(root, "venv")]).status !== 0) throw new Error("disposable Hermes venv setup failed");
    if (run(python, ["-m", "pip", "--isolated", "--disable-pip-version-check", "install", "--no-cache-dir", `hermes-agent==${VERSION}`], 180_000).status !== 0)
      throw new Error("pinned Hermes install failed");
  }
  const hermes = (args: string[]) => uv
    ? run("uv", ["--no-config", "run", "--isolated", "--no-project", "--with", `hermes-agent==${VERSION}`, "hermes", ...args], 180_000)
    : run(join(root, "venv", "bin", "hermes"), args);
  const version = hermes(["--version"]);
  if (version.status !== 0 || !/\b0\.19\.0\b/.test(version.stdout)) throw new Error("pinned Hermes version was not confirmed");
  const help = hermes(["gateway", "--help"]);
  const methods = help.stdout.match(/\{([a-z][a-z0-9-]*(?:,[a-z][a-z0-9-]*)+)\}/)?.[1];
  if (help.status !== 0 || !methods || methods.length > 300) throw new Error("gateway command inventory was unavailable");
  const attach = hermes(["gateway", "attach", "--help"]);
  const offered = methods.split(",").includes("attach");
  const absent = !offered && attach.status === 2;
  console.log(`Hermes ${VERSION} gateway commands: ${methods}`);
  console.log(`gateway attach: ${absent ? "absent" : "unexpected surface; needs separate qualification"}`);
  console.log("own ticket: not reached; no chat or gateway started");
  console.log(`COTAL_SMOKE_SENTINEL cells=2 passed=${absent ? 2 : 1} failed=${absent ? 0 : 1}`);
  if (!absent) process.exitCode = 1;
} finally {
  await mock.close();
  rmSync(root, { recursive: true, force: true });
}
