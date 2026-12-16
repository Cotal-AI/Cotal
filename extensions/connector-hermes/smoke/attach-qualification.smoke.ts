/** Qualify the released gateway against a disposable profile and local fixture provider. */
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
  const configPath = join(home, "config.yaml");
  const baseline = {
    model: { default: "mock-model", provider: "custom", base_url: mock.url },
    plugins: { enabled: [] },
    platform_toolsets: { qualification: ["qualification"] },
    approvals: { destructive_slash_confirm: false },
  };
  writeFileSync(configPath, JSON.stringify(baseline));
  writeFileSync(configPath, JSON.stringify({ ...baseline, plugins: { enabled: ["qualification"] } }));
  const run = (bin: string, args: string[], timeout = 30_000) => spawnSync(bin, args, { cwd: root, env, encoding: "utf8", timeout });
  const uv = run("uv", ["--version"]).status === 0;
  const python = join(root, "venv", "bin", "python");
  if (uv) {
    writeFileSync(join(root, "pyproject.toml"), `[project]\nname = "hermes-qualification"\nversion = "0.0.0"\nrequires-python = ">=3.11"\ndependencies = ["hermes-agent==${VERSION}"]\n[tool.uv]\npackage = false\n`);
  } else {
    if (run("python3", ["-m", "venv", join(root, "venv")]).status !== 0) throw new Error("disposable Hermes venv setup failed");
  }
  const install = uv
    ? run("uv", ["sync", "--quiet", "--project", root], 180_000)
    : run(python, ["-m", "pip", "--isolated", "--disable-pip-version-check", "install", "--no-cache-dir", `hermes-agent==${VERSION}`], 180_000);
  console.log(`install: ${install.status === 0 ? "passed" : "failed"} (exit ${install.status ?? "none"})`);
  if (install.status !== 0) throw new Error("pinned Hermes install failed");
  const uvArgs = (program: string, args: string[]) => ["run", "--quiet", "--no-sync", "--project", root, program, ...args];
  const pinned = (program: string, args: string[]) => uv
    ? run("uv", uvArgs(program, args), 120_000)
    : run(join(root, "venv", "bin", program), args, 120_000);
  const metadata = pinned("python", ["-c", "from importlib.metadata import version; print(version('hermes-agent'))"]);
  if (metadata.status !== 0 || metadata.stdout.trim() !== VERSION) throw new Error("installed Hermes package version did not match the pin");
  const hermes = (args: string[]) => pinned("hermes", args);
  const version = hermes(["--version"]);
  const stdoutVersion = /\b0\.19\.0\b/.test(version.stdout ?? "");
  const stderrVersion = /\b0\.19\.0\b/.test(version.stderr ?? "");
  if (version.status !== 0 || !(stdoutVersion || stderrVersion)) {
    const word = version.stderr?.trim().split(/\s+/, 1)[0]?.toLowerCase().replace(/:$/, "");
    const knownWords = new Set(["error", "warning", "traceback", "usage", "hermes", "uv", "python", "failed"]);
    console.log(`version step: exit ${version.status ?? "none"}; stdout has ${VERSION}: ${stdoutVersion}; stderr has ${VERSION}: ${stderrVersion}; first stderr word: ${word && knownWords.has(word) ? word : "other"}`);
    throw new Error("pinned Hermes version was not confirmed");
  }
  const help = hermes(["gateway", "--help"]);
  const methods = help.stdout.match(/\{([a-z][a-z0-9-]*(?:,[a-z][a-z0-9-]*)+)\}/)?.[1];
  if (help.status !== 0 || !methods || methods.length > 300) throw new Error("gateway command inventory was unavailable");
  const attach = hermes(["gateway", "attach", "--help"]);
  const offered = methods.split(",").includes("attach");
  const classified = offered ? attach.status === 0 : attach.status === 2;
  console.log(`Hermes ${VERSION} gateway commands: ${methods}`);
  console.log(`gateway attach: ${classified ? (offered ? "present" : "absent") : "not proven"}`);
  console.log("own ticket: not reached");
  console.log("plugin dir: plugins/qualification; opt-in: plugins.enabled");
  const script = fileURLToPath(new URL("./attach-qualification.probe.py", import.meta.url));
  const probe = await new Promise<{ stdout: string; ok: boolean }>((resolve) => {
    const args = uv ? uvArgs("python", [script]) : [script];
    execFile(uv ? "uv" : python, args, { cwd: root, env, encoding: "utf8", timeout: 180_000 }, (error, stdout) => resolve({ stdout, ok: !error }));
  });
  const labels = ["plugin registration", "native tool context", "resumed tool context"];
  const outcomes = labels.map((label) => probe.stdout.split("\n").includes(`${label}: passed`));
  for (const [i, label] of labels.entries()) console.log(`${label}: ${outcomes[i] ? "passed" : "not proven"}`);
  console.log(`tool context session id: ${probe.stdout.split("\n").includes("tool context session id: present") ? "present" : "not proven"}`);
  console.log(`matches chat: ${outcomes[1]}`);
  console.log(`after resume: ${outcomes[2]}`);
  const snapshot = pinned("python", [script, "--config-snapshot"]);
  let actual: Record<string, unknown> | undefined;
  try { actual = JSON.parse(snapshot.stdout.split("\n").find((line) => line.startsWith("config snapshot: "))?.slice(17) ?? ""); } catch { /* No serialized snapshot. */ }
  const expected: Record<string, unknown> = { ...baseline, plugins: { enabled: ["qualification"] } };
  const changed = actual ? [...new Set([...Object.keys(expected), ...Object.keys(actual)])].filter((key) => !isDeepStrictEqual(expected[key], actual?.[key])) : [];
  const safeKeys = changed.filter((key) => Object.hasOwn(expected, key));
  const untouched = snapshot.status === 0 && !!actual && changed.length === 0;
  const changedLabels = [...safeKeys, ...(safeKeys.length === changed.length ? [] : ["additional keys"])];
  console.log(`other settings touched: ${untouched ? "none" : actual ? changedLabels.join(",") : "not proven"}`);
  const passed = Number(classified) + outcomes.filter(Boolean).length + Number(untouched);
  console.log(`COTAL_SMOKE_SENTINEL cells=5 passed=${passed} failed=${5 - passed}`);
  if (passed !== 5 || !probe.ok) process.exitCode = 1;
} finally {
  await mock.close();
  rmSync(root, { recursive: true, force: true });
}
