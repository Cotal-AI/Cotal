/** Qualify the released gateway against a disposable profile and local fixture provider. */
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  const comment = "# qualification comment";
  const configText = (config: Record<string, unknown>) => `${comment}\n${JSON.stringify(config)}\n`;
  writeFileSync(configPath, configText({ ...baseline, plugins: { enabled: ["qualification"] } }));
  const run = (bin: string, args: string[], timeout = 30_000) => spawnSync(bin, args, { cwd: root, env, encoding: "utf8", timeout });
  if (run("uv", ["--version"]).status !== 0) {
    console.log("install: not reached; uv is unavailable on PATH");
    throw new Error("qualification requires uv on PATH");
  }
  writeFileSync(join(root, "pyproject.toml"), `[project]\nname = "hermes-qualification"\nversion = "0.0.0"\nrequires-python = ">=3.11"\ndependencies = ["hermes-agent==${VERSION}"]\n[tool.uv]\npackage = false\n`);
  const install = run("uv", ["sync", "--quiet", "--project", root], 180_000);
  console.log(`install: ${install.status === 0 ? "passed" : "failed"} (exit ${install.status ?? "none"})`);
  if (install.status !== 0) throw new Error("pinned Hermes install failed");
  const uvArgs = (program: string, args: string[]) => ["run", "--quiet", "--no-sync", "--project", root, program, ...args];
  const pinned = (program: string, args: string[]) => run("uv", uvArgs(program, args), 120_000);
  const metadata = pinned("python", ["-c", "from importlib.metadata import version; print(version('hermes-agent'))"]);
  if (metadata.status !== 0 || metadata.stdout.trim() !== VERSION) throw new Error("installed Hermes package version did not match the pin");
  const hermes = (args: string[]) => pinned("hermes", args);
  const version = hermes(["--version"]);
  const release = /\bv?0\.19\.0\b/;
  const stdoutVersion = release.test(version.stdout ?? "");
  const stderrVersion = release.test(version.stderr ?? "");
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
    execFile("uv", uvArgs("python", [script]), { cwd: root, env, encoding: "utf8", timeout: 180_000 }, (error, stdout) => resolve({ stdout, ok: !error }));
  });
  const labels = ["plugin registration", "native tool context", "resumed tool context", "bound native reads", "moved native route refused",
    "preapproval events excluded", "bound native turn events", "bound turn start and end", "sibling events excluded", "withheld native text excluded", "refused turn ended"];
  const outcomes = labels.map((label) => probe.stdout.split("\n").includes(`${label}: passed`));
  for (const [i, label] of labels.entries()) console.log(`${label}: ${outcomes[i] ? "passed" : "not proven"}`);
  console.log(`tool context session id: ${probe.stdout.split("\n").includes("tool context session id: present") ? "present" : "not proven"}`);
  console.log(`matches chat: ${outcomes[1]}`);
  console.log(`after resume: ${outcomes[2]}`);
  const snapshot = pinned("python", [script, "--config-snapshot"]);
  let actual: Record<string, unknown> | undefined;
  try { actual = JSON.parse(snapshot.stdout.split("\n").find((line) => line.startsWith("config snapshot: "))?.slice(17) ?? ""); } catch { /* No serialized snapshot. */ }
  const after = readFileSync(configPath);
  const stockHome = join(root, "hermes-stock");
  mkdirSync(stockHome);
  const stockConfig = join(stockHome, "config.yaml");
  const stockBefore = configText(baseline);
  writeFileSync(stockConfig, stockBefore);
  const stockEnv = { ...env, HERMES_HOME: stockHome };
  const stock = await new Promise<boolean>((resolve) => {
    execFile("uv", uvArgs("python", [script, "--stock-startup"]), { cwd: root, env: stockEnv, timeout: 120_000 }, (error) => resolve(!error));
  });
  const stockSnapshot = stock ? spawnSync("uv", uvArgs("python", [script, "--config-snapshot"]), { cwd: root, env: stockEnv, encoding: "utf8", timeout: 30_000 }) : undefined;
  let stockActual: Record<string, unknown> | undefined;
  try { stockActual = JSON.parse(stockSnapshot?.stdout.split("\n").find((line) => line.startsWith("config snapshot: "))?.slice(17) ?? ""); } catch { /* No serialized snapshot. */ }
  let preserved = false;
  if (stockSnapshot?.status === 0 && stockActual && snapshot.status === 0 && actual) {
    const pluginSettings = (value: unknown) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "enabled"));
    };
    const comparable = { ...actual, plugins: pluginSettings(actual.plugins) };
    const stockComparable = { ...stockActual, plugins: pluginSettings(stockActual.plugins) };
    const keys = [...new Set([...Object.keys(comparable), ...Object.keys(stockComparable)])];
    const differing = keys.filter((key) => Object.hasOwn(comparable, key) !== Object.hasOwn(stockComparable, key) ||
      !isDeepStrictEqual(Reflect.get(comparable, key), Reflect.get(stockComparable, key))).length;
    const enabled = actual.plugins && typeof actual.plugins === "object" && !Array.isArray(actual.plugins) ? Reflect.get(actual.plugins, "enabled") : undefined;
    const enabledExact = isDeepStrictEqual(enabled, ["qualification"]);
    const stockAfter = readFileSync(stockConfig, "utf8");
    const commentSame = after.toString("utf8").includes(comment) === stockAfter.includes(comment);
    console.log(`config comparison: keys compared=${keys.length}; keys differing=${differing}; enabled exact=${enabledExact ? "yes" : "no"}; comment same=${commentSame ? "yes" : "no"}`);
    preserved = differing === 0 && enabledExact && commentSame;
  } else console.log("stock config comparison: not proven");
  const passed = Number(classified) + outcomes.filter(Boolean).length + Number(preserved);
  const cells = labels.length + 2;
  console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${passed} failed=${cells - passed}`);
  if (passed !== cells || !probe.ok) process.exitCode = 1;
} finally {
  await mock.close();
  rmSync(root, { recursive: true, force: true });
}
