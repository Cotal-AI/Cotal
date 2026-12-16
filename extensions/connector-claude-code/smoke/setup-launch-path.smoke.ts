/**
 * The Claude Code setup the Manager runs for a machine runs Claude with the PATH Claude was found on,
 * and writes that PATH nowhere. It drives the BUILT package (dist/index.js, whose setup worker loads
 * the same bundle), so the copy of the connector a Manager installs is the one read here.
 *
 *  W1  the setup completes with a stand-in Claude pinned by absolute path;
 *  W2  every Claude run the setup made got the PATH it was handed;
 *  A5  no file under the Claude config, the plugin cache, the Cotal home or the home folder holds that
 *      PATH's marked folder: the plugin files, the plugin manifest and Claude's user config included.
 *
 * Run: pnpm smoke:claude-setup-launch-path
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { claudeSetupProvider } from "../dist/index.js";

if (process.platform === "win32") skipSuite("the stand-in Claude is a POSIX script");

const { check, finish, passed, failed } = createSuite();
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-claude-setup-path-")));
// The marked folder appears in nothing but the PATH handed to the setup.
const MARK = "a5-marked-account-folder";
const marked = join(root, MARK), service = join(root, "service-bin"), claudeBin = join(root, "claude-bin"), logs = join(root, "logs");
const home = join(root, "home"), config = join(home, ".claude"), cotalHome = join(home, ".cotal");
for (const dir of [marked, service, claudeBin, logs, home, config]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const runs = join(logs, "claude-runs.log");

const keys = ["HOME", "USERPROFILE", "COTAL_HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_PLUGIN_CACHE_DIR", "XDG_CONFIG_HOME", "PATH"] as const;
const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
Object.assign(process.env, { HOME: home, USERPROFILE: home, COTAL_HOME: cotalHome, CLAUDE_CONFIG_DIR: config, XDG_CONFIG_HOME: join(home, ".config"), PATH: service });
delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR;

const market = join(cotalHome, "claude-plugin"), plugin = join(market, "cotal"), userConfig = join(config, ".claude.json");
// A writable marketplace folder, as a set-up account has.
mkdirSync(market, { recursive: true, mode: 0o700 });
const claude = join(claudeBin, "claude");
// A stand-in for the Claude commands setup runs; each run records the PATH it was started with.
writeFileSync(claude, `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
appendFileSync(${JSON.stringify(runs)}, JSON.stringify(process.env.PATH ?? null) + "\\n");
const args = process.argv.slice(2);
const manifestPath = ${JSON.stringify(join(plugin, ".claude-plugin", "plugin.json"))};
const version = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")).version : "0.0.0";
switch (args.slice(0, 3).join(" ")) {
  case "--version": console.log("2.0.0"); break;
  case "plugin list --json": console.log(JSON.stringify([{ id: "cotal@cotal-mesh", scope: "user", enabled: true, version, readFromFolder: ${JSON.stringify(plugin)} }])); break;
  case "plugin marketplace list": console.log("[]"); break;
  case "plugin marketplace add": case "plugin marketplace update": case "plugin install cotal@cotal-mesh": case "plugin update cotal@cotal-mesh": break;
  case "mcp add --scope": writeFileSync(${JSON.stringify(userConfig)}, JSON.stringify({ mcpServers: { cotal: { command: args[6], args: args.slice(7) } } })); break;
  default: process.exit(1);
}
`, { mode: 0o700 });

/** Every file under `dir`, links not followed. */
const files = (dir: string): string[] => {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  return names.flatMap((name) => {
    const path = join(dir, name);
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat?.isDirectory() ? files(path) : stat?.isFile() ? [path] : [];
  });
};

try {
  const resolvedPath = [service, marked].join(delimiter);
  // `resolvedPath` is the setup input field the fix adds; a provider built before it ignores the key.
  const input: Record<string, unknown> = { cotal: [process.execPath, join(root, "cotal.js")], machineHost: true, resolvedBinaries: { claude }, resolvedPath };
  let result: string;
  try {
    result = await claudeSetupProvider.connector!.run(input as unknown as Parameters<NonNullable<typeof claudeSetupProvider.connector>["run"]>[0]);
  } catch (error) {
    result = `threw: ${(error as Error).message}`;
  }
  check("W1: the Manager's Claude setup completes with Claude pinned by its absolute path", /user MCP entry `?cotal`? (registered|replaced|current)/.test(result), { result });

  const seen = (() => { try { return readFileSync(runs, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string | null); } catch { return []; } })();
  check("W2: every Claude run the setup made got the PATH Claude was found on",
    seen.length > 0 && seen.every((path) => path === resolvedPath), { runs: seen.length, paths: [...new Set(seen)].map((p) => p?.split(delimiter).map((d) => relative(root, d))) });

  const written = [home].flatMap(files);
  const named = [join(plugin, ".mcp.json"), join(plugin, "hooks", "hooks.json"), join(plugin, ".claude-plugin", "plugin.json"), userConfig];
  const holding = written.filter((file) => readFileSync(file).includes(MARK));
  check("A5: no file the setup wrote holds the PATH it was handed (plugin files, manifest and Claude's user config read)",
    named.every((file) => written.includes(file)) && holding.length === 0,
    { missing: named.filter((file) => !written.includes(file)).map((file) => relative(root, file)), holding: holding.map((file) => relative(root, file)), read: written.length });
} catch (error) {
  check(`a cell threw: ${(error as Error).stack ?? String(error)}`, false);
} finally {
  for (const key of keys) {
    if (before[key] === undefined) delete process.env[key];
    else process.env[key] = before[key];
  }
  rmSync(root, { recursive: true, force: true });
}

const EXPECTED_CHECKS = 3;
if (passed() + failed() !== EXPECTED_CHECKS) check(`ran ${passed() + failed()} of ${EXPECTED_CHECKS} checks`, false);
console.log(`setup-launch-path.smoke: ${passed()} passed, ${failed()} failed`);
finish();
