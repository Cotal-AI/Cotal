import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import {
  acquireLock,
  globalConfigPath,
  mcpServerProblem,
  registry,
  writePrivateRecord,
  type ConnectorSetupInput,
  type ConnectorSetupProvider,
  type ConnectorSkillsSetupInput,
  type ConnectorStatusInput,
  type ConnectorStatusRow,
  type McpServerSpec,
  type SignedInSpace,
} from "@cotal-ai/core";
import { ConnectorRefreshDeferredError, ENV_REFERENCE, isConfigProtected, isDirectoryProtected, npmProgram, setupCommandEnv } from "@cotal-ai/connector-core";
import { CLI_RECORD } from "./cli-record.js";
import { desktopConfigPath, desktopEntryCurrent, desktopNameClash, readDesktopEntry, writeDesktopEntry, type DesktopEntry } from "./desktop-config.js";
import { claudeUserMcpPath, claudeUserMcpServers } from "./user-mcp.js";
import { win32CreationAsset } from "./win32-creation-asset.js";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** One installed-plugin entry, as `claude plugin list --json` reports it. */
type PluginEntry = Record<string, unknown>;

/** What the `cotal` plugin carries from this package. */
const COTAL_ASSETS = [
  join(".claude-plugin", "plugin.json"), ".mcp.json", "hooks", "types", "monitors", "dist/seat.cjs", "dist/mcp.cjs", "dist/docs-bundle.bin", "dist/docs-index.bin", "dist/hook.cjs", "dist/monitor.cjs", "dist/command-reader.cjs",
  ...(process.platform === "win32" ? [win32CreationAsset] : []),
] as const;

/** The version the materialized `cotal` plugin carries: this release, then a digest of every file it
 *  holds, so `cotal status` can tell a copy an earlier release wrote. */
function pluginVersion(root: string, assets: readonly string[], files: Readonly<Record<string, string>>): string {
  const hash = createHash("sha256");
  const add = (path: string, bytes: Buffer | string) => hash.update(`${path}\0${bytes.length}\0`).update(bytes);
  const walk = (path: string): void => {
    if (statSync(path).isDirectory()) for (const entry of readdirSync(path).sort()) walk(join(path, entry));
    else add(relative(root, path), readFileSync(path));
  };
  for (const asset of [...assets].sort()) walk(join(root, asset));
  for (const [path, text] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) add(path, text);
  const release = (JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as { version: string }).version;
  return `${release}+${hash.digest("hex").slice(0, 12)}`;
}

/** What the installed files name: the CLI, and the Node that runs their own server and helpers when it isn't the CLI's. */
interface Programs { readonly cotal: ConnectorSetupInput["cotal"]; readonly node?: string }

function hostNode({ cotal, node = cotal[0] }: Programs): string {
  if (!node) throw new Error("the Cotal CLI record has no Node executable");
  return node;
}

/** What the plugin's record on disk names. */
function recordedPrograms(): Programs {
  const { argv, node } = JSON.parse(readFileSync(join(marketplaceDir(), "cotal", "dist", CLI_RECORD), "utf8")) as { argv: string[]; node?: string };
  return { cotal: argv, ...(node ? { node } : {}) };
}

/** The Node an unchanged installation names: a separate one from its record, or this process's. */
function expectedNode(): string {
  try { return recordedPrograms().node ?? process.execPath; } catch { return process.execPath; }
}

/** Materialize the `cotal` plugin for these programs and return the version it carries. */
function materializeCotal(programs: Programs): string {
  for (const asset of COTAL_ASSETS) if (!existsSync(join(PACKAGE_ROOT, asset))) throw new Error(`plugin asset missing: ${join(PACKAGE_ROOT, asset)}`);
  // How the plugin's server runs the CLI for a plain session's `cotal_connect`, by absolute path:
  // Claude Desktop starts a server with a minimal PATH.
  const files = pluginFiles(programs);
  const version = pluginVersion(PACKAGE_ROOT, COTAL_ASSETS, files);
  materialize("cotal", PACKAGE_ROOT, COTAL_ASSETS, version, files);
  return version;
}

/** Bind every installed entrypoint to one Node by absolute path, including minimal app PATHs. */
function pluginFiles(programs: Programs): Record<string, string> {
  const node = hostNode(programs);
  if (process.platform === "win32" && /[\"%!\r\n]/.test(node))
    throw new Error("the Node executable path contains characters Claude's Windows command hooks cannot safely run");
  const quoted = process.platform === "win32" ? `"${node}"` : `'${node.replace(/'/g, "'\\''")}'`;
  const mcp = JSON.parse(readFileSync(join(PACKAGE_ROOT, ".mcp.json"), "utf8")) as { mcpServers: { cotal: { command: string } } };
  mcp.mcpServers.cotal.command = node;
  const hooks = JSON.parse(readFileSync(join(PACKAGE_ROOT, "hooks", "hooks.json"), "utf8")) as {
    hooks: Record<string, Array<{ hooks: Array<{ command?: string }> }>>;
  };
  for (const groups of Object.values(hooks.hooks)) for (const group of groups) for (const hook of group.hooks) {
    if (hook.command === 'node "${CLAUDE_PLUGIN_ROOT}/dist/hook.cjs"')
      hook.command = quoted + ' "${CLAUDE_PLUGIN_ROOT}/dist/hook.cjs"';
  }
  return {
    [`dist/${CLI_RECORD}`]: `${JSON.stringify({ argv: programs.cotal, ...(programs.node ? { node } : {}) })}\n`,
    ".mcp.json": `${JSON.stringify(mcp, null, 2)}\n`,
    "hooks/hooks.json": `${JSON.stringify(hooks, null, 2)}\n`,
  };
}

/** The `cotal` entry Claude Desktop runs: the materialized server, started by the plugin's own
 *  node. Desktop starts it with its own environment, so a non-default Cotal home goes with it. */
function desktopEntry(node: string): DesktopEntry {
  return {
    command: node,
    args: [join(marketplaceDir(), "cotal", "dist", "seat.cjs"), "--desktop"],
    ...(process.env.COTAL_HOME ? { env: { COTAL_HOME: process.env.COTAL_HOME } } : {}),
  };
}

/** The user-scope MCP entry `cotal` that Claude Code's own configuration must declare: Claude Code
 *  binds the wake channel of a session Cotal launched (`server:cotal`) only to a server named in its
 *  user config or the project's `.mcp.json`, never to the launch's `--mcp-config` entry alone. The
 *  entry is the plugin's own server, command and arguments included, so a plain session runs one
 *  process for both and a managed launch's same-named entry replaces it. */
function userServerEntry(node: string): McpServerSpec & { command: string; args: string[] } {
  const mcp = JSON.parse(readFileSync(join(PACKAGE_ROOT, ".mcp.json"), "utf8")) as { mcpServers: { cotal: { args: string[] } } };
  return { command: node, args: mcp.mcpServers.cotal.args.map((arg) => arg.replace("${CLAUDE_PLUGIN_ROOT}", join(marketplaceDir(), "cotal"))) };
}

/** What `claude mcp add` has to do for the user-scope entry, from what the user config declares now.
 *  Exported so a suite grades the comparison the registration acts on. */
export function userServerState(current: unknown, desired: McpServerSpec): "current" | "replace" | "add" {
  if (current === undefined) return "add";
  const entry = current as { command?: unknown; args?: unknown; type?: unknown };
  const args = Array.isArray(entry.args) ? entry.args : [];
  const same = entry.command === desired.command && (entry.type === undefined || entry.type === "stdio") &&
    args.length === (desired.args ?? []).length && args.every((arg, i) => arg === desired.args![i]);
  return same ? "current" : "replace";
}

const protectedClaudeConfig = (path: string, change: string): string =>
  `${change} was not updated because ${path} is read-only. Make that file writable, then run \`cotal update\`.`;

/** Register the user-scope entry through `claude mcp add`, replacing one that names another server,
 *  and read it back: a registration Claude did not keep is an error, not a seat that never wakes. */
function registerUserServer(node: string, refreshing = false): string {
  const desired = userServerEntry(node);
  const state = userServerState(claudeUserMcpServers().cotal, desired);
  if (state === "current") return "user MCP entry cotal current";
  const path = claudeUserMcpPath();
  if (isConfigProtected(path)) {
    const detail = protectedClaudeConfig(path, "The Claude Code user MCP entry cotal");
    if (!refreshing) throw new Error(detail);
    return detail;
  }
  if (state === "replace") {
    const removed = command("mcp", "remove", "--scope", "user", "cotal");
    if (removed.status !== 0) throw new Error(`mcp remove failed (cotal):\n${removed.output}`);
  }
  const added = command("mcp", "add", "--scope", "user", "cotal", "--", desired.command, ...desired.args);
  if (added.status !== 0) throw new Error(`mcp add failed (cotal):\n${added.output}`);
  if (userServerState(claudeUserMcpServers().cotal, desired) !== "current")
    throw new Error("the user-scope MCP entry cotal was not registered as requested");
  return `user MCP entry \`cotal\` ${state === "replace" ? "replaced" : "registered"}`;
}

/** Whether Claude Code's user config declares the `cotal` server the wake channel of a launched
 *  session binds to; a managed launch is refused without it. */
function userServerRow(installed: boolean): ConnectorStatusRow {
  let declared: boolean;
  try {
    const entry = claudeUserMcpServers().cotal;
    declared = entry !== undefined;
    const path = claudeUserMcpPath();
    if (installed && userServerState(entry, userServerEntry(expectedNode())) !== "current" && isConfigProtected(path)) {
      return { label: "Claude wake channel", state: "warn", text: protectedClaudeConfig(path, "The Claude Code user MCP entry cotal") };
    }
  } catch (e) {
    return { label: "Claude wake channel", state: "error", text: (e as Error).message };
  }
  return declared
    ? { label: "Claude wake channel", state: "ok", text: "user MCP entry cotal registered" }
    : { label: "Claude wake channel", state: "off", text: "user MCP entry `cotal` not registered · run `cotal setup` on a space host or `cotal daemon setup --space <space>` on a daemon-connected computer" };
}

/** Desktop chat supplies no native session, so its local server cannot join a signed-in space. It
 *  joins one only through the hosted connector the space advertises. */
function hostedConnector(s: SignedInSpace): string {
  const next = s.hostedConnector ? `add ${s.hostedConnector} under Settings > Connectors > Add custom connector`
    : s.unread ? `its hosted connector could not be read (${s.unread})`
    : `"${s.space}" advertises no hosted connector`;
  return `chat joins signed-in space "${s.space}" only through a hosted connector: ${next}`;
}

/** Write the `cotal` entry into Claude Desktop's config where Desktop is installed. With `add` false
 *  only an entry already there is brought current. Setup for a signed-in space writes nothing there
 *  and names the hosted connector instead, and nothing is written while Desktop runs. `undefined`
 *  when there was nothing to do. */
function desktop(node: string, add: boolean, signedIn?: SignedInSpace): string | undefined {
  const path = desktopConfigPath();
  if (!path || !existsSync(dirname(path))) return undefined;
  if (signedIn) return `Claude Desktop ${hostedConnector(signedIn)}`;
  if (!add && readDesktopEntry(path) === undefined) return undefined;
  const state = writeDesktopEntry(path, desktopEntry(node));
  if (state === "read-only") {
    const detail = protectedClaudeConfig(path, "The Claude Desktop MCP entry");
    if (add) throw new Error(detail);
    return detail;
  }
  if (state === "not added" || state === "not updated")
    return `Claude Desktop ${state}: Claude Desktop is running and writes back the config it read when it started, which would drop the entry. Quit Claude Desktop, then run \`cotal setup\` again from a terminal outside it`;
  return `Claude Desktop ${state}${state === "current" ? "" : "; quit and reopen Claude Desktop to load it"}`;
}

const DOCS_URL = "https://github.com/Cotal-AI/Cotal/blob/main/docs/connect-claude.mdx";
const MARKETPLACE = "cotal-mesh";

// Plugin setup and status each run several Claude commands. Keep their PATH local to the request.
const setupPath = new AsyncLocalStorage<string | undefined>();
function claudeRunEnv(): NodeJS.ProcessEnv {
  const path: unknown = workerData?.resolvedPath ?? setupPath.getStore();
  return setupCommandEnv(typeof path === "string" ? path : undefined);
}

/** Desktop includes a Code executable even when the person has not installed the terminal CLI. */
function findClaudeCommand(): string | undefined {
  // The wake worker gets the exact harness found by the retained Manager, even when it
  // is outside the service's inherited PATH. Never fall back if that selected copy fails.
  const pinned: string | undefined = workerData?.machineWakeClaude;
  if (pinned !== undefined && !isAbsolute(pinned)) throw new Error("The machine Manager did not provide an absolute Claude Code executable path.");
  const program = npmProgram(pinned ?? "claude", claudeRunEnv());
  const terminal = spawnSync(program, ["--version"], { env: claudeRunEnv(), stdio: "ignore", timeout: 5_000, killSignal: "SIGKILL", windowsHide: true });
  if (terminal.status === 0) return program;
  if (pinned !== undefined || (terminal.error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT")
    throw new Error("The installed Claude Code command could not run. Repair it before running `cotal setup`.");
  const config = desktopConfigPath();
  const app = config ? dirname(config) : process.platform === "linux"
    ? join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "Claude")
    : undefined;
  if (!app || !existsSync(join(app, "claude-code"))) return undefined;
  const cache = join(app, "claude-code");
  const versions = readdirSync(cache, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d+\.\d+\.\d+$/.test(entry.name))
    .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
  const executable = process.platform === "win32" ? "claude.exe" : "claude";
  for (const version of versions) {
    const root = join(cache, version.name);
    for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const candidates = process.platform === "darwin"
        ? [join(root, entry.name, "claude.app", "Contents", "MacOS", "claude"), join(root, entry.name, executable)]
        : [join(root, entry.name, executable)];
      for (const candidate of candidates) {
        if (!existsSync(candidate)) continue;
        if (spawnSync(candidate, ["--version"], { stdio: "ignore", timeout: 5_000, killSignal: "SIGKILL", windowsHide: true }).status !== 0)
          throw new Error("Claude Desktop's bundled Code executable could not run. Update or reinstall Claude Desktop.");
        return candidate;
      }
    }
  }
  return undefined;
}

function claudeCommand(): string {
  const command = findClaudeCommand();
  if (command) return command;
  throw new Error("Claude Code is unavailable. Install it or open Desktop's Code tab, then retry setup.");
}

function claudeAvailable(): boolean {
  try {
    return findClaudeCommand() !== undefined;
  } catch {
    return false;
  }
}

function cotalHome(): string {
  if (process.env.COTAL_HOME) return process.env.COTAL_HOME;
  if (process.platform === "win32" && process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, "Cotal");
  return join(homedir(), ".cotal");
}

function marketplaceDir(): string {
  return join(cotalHome(), "claude-plugin");
}

function pluginCacheDir(): string {
  const config = process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
  return process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR?.trim() || join(config, "plugins");
}

/** The guidance when a shared registration belongs to another Cotal home, including a profile with
 *  only its MCP entry left; undefined when every registration belongs to this home. */
function foreignRegistration(): string | undefined {
  const canonical = (path: string) => existsSync(path) ? realpathSync(path) : resolve(path);
  const check = (home: string, registration: string) => canonical(home) === canonical(cotalHome()) ? undefined
    : `${registration} belongs to Cotal home ${home}, not ${cotalHome()}. Use that COTAL_HOME or a separate CLAUDE_CONFIG_DIR and plugin cache for this home.`;
  const result = command("plugin", "marketplace", "list", "--json");
  if (result.status !== 0) throw new Error(`plugin marketplace list failed:\n${result.output}`);
  const entries: unknown = JSON.parse(result.output);
  if (!Array.isArray(entries)) throw new Error("Claude's marketplace list has an unsupported shape");
  const market = entries.find((entry) => entry?.name === MARKETPLACE);
  if (market?.source === "directory") {
    if (typeof market.path !== "string" || !market.path) throw new Error("Claude's cotal-mesh marketplace has no directory path");
    const foreign = check(dirname(market.path), "Claude marketplace cotal-mesh");
    if (foreign) return foreign;
  }
  const server = claudeUserMcpServers().cotal as { args?: unknown } | undefined;
  if (Array.isArray(server?.args)) for (const arg of server.args) {
    if (typeof arg === "string" && /[\\/]claude-plugin[\\/]cotal[\\/]dist[\\/](?:seat|mcp)\.cjs$/.test(arg)) {
      const foreign = check(dirname(dirname(dirname(dirname(arg)))), "Claude user MCP entry cotal");
      if (foreign) return foreign;
    }
  }
  return undefined;
}

/** Refuse before either shared registration moves. */
function assertRegistrationHome(): void {
  const foreign = foreignRegistration();
  if (foreign) throw Object.assign(new Error(foreign), { name: "ForeignConnectorRegistrationError" });
}

function protectedMarketplaceCause(remedyCommand: string): { message: string; nonDirectory?: true } | undefined {
  const market = marketplaceDir();
  if (!isDirectoryProtected(market)) {
    const entry = statSync(market, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) return {
      message: `${market} is not a directory. Move that entry aside to an unused path, then run \`${remedyCommand}\` again.`,
      nonDirectory: true,
    };
    return undefined;
  }
  try {
    const link = lstatSync(market, { throwIfNoEntry: false });
    if (link?.isSymbolicLink() && !statSync(market, { throwIfNoEntry: false })) {
      const target = readlinkSync(market);
      return { message: `${market} is a symbolic link to a missing target (${target}). Restore the link's target or replace the broken link, then run \`${remedyCommand}\`.` };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      return { message: `${market} is a symbolic-link loop. Replace the broken link with a writable and searchable directory, then run \`${remedyCommand}\`.` };
    }
  }
  return { message: `${market} is read-only. Make that directory writable and searchable, then run \`${remedyCommand}\`.` };
}

/** Keep materialization, native registration and verification in one cross-process transaction. */
function withPluginLock<T>(run: () => T): T {
  const blocked = protectedMarketplaceCause("cotal setup");
  if (blocked) throw new Error(blocked.message);
  const locks: ReturnType<typeof acquireLock>[] = [];
  try {
    const paths = [
      join(marketplaceDir(), ".setup.lock"),
      join(process.env.CLAUDE_CONFIG_DIR?.trim() || homedir(), ".cotal-setup.lock"),
      join(pluginCacheDir(), ".cotal-setup.lock"),
    ].map((path) => {
      const parent = dirname(path);
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      return join(realpathSync(parent), basename(path));
    });
    for (const path of [...new Set(paths)].sort())
      locks.push(acquireLock(path, { label: "Claude plugin setup" }));
    return run();
  } finally {
    for (const lock of locks.reverse()) lock.release();
  }
}

export function materialize(name: string, root: string, assets: readonly string[], version?: string, files: Readonly<Record<string, string>> = {}): void {
  const market = marketplaceDir();
  mkdirSync(market, { recursive: true });
  const dest = join(market, name);
  const staging = `${dest}.staging.${process.pid}`;
  const old = `${dest}.old.${process.pid}`;
  const orphans = readdirSync(market, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && (entry.name.startsWith(`${name}.old.`) || entry.name.startsWith(`${name}.staging.`)))
    .map((entry) => entry.name);
  if (!existsSync(dest)) {
    const recoverable = orphans.find((entry) => entry.startsWith(`${name}.old.`));
    if (recoverable) renameSync(join(market, recoverable), dest);
  }
  for (const entry of orphans) rmSync(join(market, entry), { recursive: true, force: true });
  let movedAside = false;
  let swapped = false;
  try {
    // Created here, never adopted: a name already at `staging` (a link included) fails the mkdir,
    // so every write below lands in a directory this call made.
    mkdirSync(staging);
    for (const asset of assets) {
      const destination = join(staging, asset);
      mkdirSync(join(destination, ".."), { recursive: true });
      cpSync(join(root, asset), destination, { recursive: true, dereference: true });
    }
    for (const [path, text] of Object.entries(files)) writeFileSync(join(staging, path), text);
    if (version) {
      const manifestPath = join(staging, ".claude-plugin", "plugin.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      manifest.version = version;
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    }
    if (existsSync(dest)) {
      renameSync(dest, old);
      movedAside = true;
    }
    renameSync(staging, dest);
    swapped = true;
    if (movedAside) rmSync(old, { recursive: true, force: true });
  } catch (error) {
    if (movedAside && !swapped && !existsSync(dest) && existsSync(old)) renameSync(old, dest);
    throw error;
  } finally {
    rmSync(staging, { recursive: true, force: true });
    if (swapped) rmSync(old, { recursive: true, force: true });
  }
}

/** `claude plugin list --json` keeps a record for every project an install was ever made in: 1.2 MB for
 *  1,782 records on one machine, past spawnSync's 1 MiB default, which cuts the output short and still
 *  reports exit 0. */
const CLAUDE_OUTPUT_LIMIT = 64 * 1024 * 1024;

function command(...args: string[]): { status: number | null; output: string } {
  return commandIn(process.cwd(), ...args);
}

/** A spawn error (output past the limit, a directory that cannot be entered) is a failure whatever the
 *  exit status says, and its message is the output. */
function commandIn(cwd: string, ...args: string[]): { status: number | null; output: string } {
  const result = spawnSync(claudeCommand(), args, { cwd, env: claudeRunEnv(), encoding: "utf8", maxBuffer: CLAUDE_OUTPUT_LIMIT, timeout: 120_000, killSignal: "SIGKILL", windowsHide: true });
  if (result.error) return { status: null, output: result.error.message };
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
}

/**
 * A marketplace entry is an OBJECT carrying `source`, never a bare name. Claude Code validates the
 * manifest either way, so the string form passes `plugin marketplace add`/`update` and then fails
 * at resolution with `Plugin "cotal" not found in marketplace "cotal-mesh"` — a message that points
 * at a stale local copy rather than at the manifest, so `marketplace update` looks like the remedy
 * and changes nothing.
 *
 * `description` is read from each plugin's own `plugin.json` rather than written here, so the two
 * files cannot drift into disagreeing about the same plugin.
 */
function marketplaceEntry(market: string, name: string): { name: string; source: string; description?: string } {
  const manifest = JSON.parse(readFileSync(join(market, name, ".claude-plugin", "plugin.json"), "utf8")) as {
    description?: unknown;
  };
  const description = typeof manifest.description === "string" ? manifest.description : undefined;
  return { name, source: `./${name}`, ...(description ? { description } : {}) };
}

/** Exported so a suite can grade the manifest that is actually written, not a second copy of it. */
export function marketplaceManifest(market: string): {
  name: string;
  description: string;
  owner: { name: string };
  plugins: { name: string; source: string; description?: string }[];
} {
  const plugins = ["cotal", "cotal-skills"]
    .filter((name) => existsSync(join(market, name, ".claude-plugin", "plugin.json")))
    .map((name) => marketplaceEntry(market, name));
  return { name: MARKETPLACE, description: "Cotal for Claude Code", owner: { name: "Cotal" }, plugins };
}

/**
 * The write half of `writeMarketplace`, split out from the `plugin marketplace add` that follows it
 * so a suite can grade the bytes that reach disk without spawning `claude`. Returns the path so a
 * caller reads back the file this wrote rather than one it rebuilt from the same inputs.
 */
export function writeMarketplaceManifest(market: string): string {
  const path = join(market, ".claude-plugin", "marketplace.json");
  mkdirSync(dirname(path), { recursive: true });
  writePrivateRecord(path, JSON.stringify(marketplaceManifest(market), null, 2) + "\n");
  return path;
}

function writeMarketplace(): void {
  const market = marketplaceDir();
  writeMarketplaceManifest(market);
  const add = command("plugin", "marketplace", "add", market);
  if (add.status !== 0 && !/already (?:exists|added|on disk)/i.test(add.output)) throw new Error(`plugin marketplace add failed:\n${add.output}`);
  // Claude Code re-reads the manifest on an update. Its answer to adding a marketplace it already has
  // changes wording between releases (2.1.295 says "already on disk"), so the update always runs.
  const update = command("plugin", "marketplace", "update", MARKETPLACE);
  if (update.status !== 0) throw new Error(`plugin marketplace update failed:\n${update.output}`);
}

/** Read native records without creating directories or locks for an absent integration. */
function installedPluginRecords(): Record<string, unknown> {
  const path = join(pluginCacheDir(), "installed_plugins.json");
  let records: unknown;
  try {
    records = (JSON.parse(readFileSync(path, "utf8")) as { plugins?: unknown }).plugins;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error("Claude's plugin records could not be read, so Cotal cannot verify their upgrade");
  }
  if (!records || typeof records !== "object" || Array.isArray(records))
    throw new Error("Claude's plugin records have an unsupported shape, so Cotal cannot verify their upgrade");
  return records as Record<string, unknown>;
}

function installedPluginForRefresh(): string | undefined {
  const records = installedPluginRecords();
  for (const name of ["cotal", "cotal-skills"]) {
    const entries = records[`${name}@${MARKETPLACE}`];
    if (entries !== undefined && (!Array.isArray(entries) || entries.length > 0)) return name;
  }
  return undefined;
}

function installedForRefresh(): PluginEntry[] {
  const name = installedPluginForRefresh();
  if (!name) return [];
  let executable: string | undefined;
  try {
    executable = findClaudeCommand();
  } catch {
    throw new Error(`${name}@${MARKETPLACE} is installed, but Claude Code is unavailable. Restore Claude Code or open Desktop's Code tab, then retry the Cotal update.`);
  }
  if (!executable) throw executableMissing();
  return listPlugins();
}

function executableMissing(): ConnectorRefreshDeferredError {
  return new ConnectorRefreshDeferredError("executable-missing", "Claude plugin refresh deferred: Cotal couldn’t find Claude Code. The installed Cotal plugins are unchanged.");
}

/** Whether Claude Code is plainly absent; a lookup that fails is left to the check under the locks. */
function claudeMissing(): boolean {
  try { return findClaudeCommand() === undefined; } catch { return false; }
}

/** Every installed plugin, as `claude plugin list --json` reports it from `cwd`. It lists local-scope
 *  installs of every project, each with its `projectPath`, but `enabled` says whether the plugin is
 *  enabled in `cwd`, not in the install's own project. */
function listPlugins(cwd = process.cwd()): PluginEntry[] {
  const result = commandIn(cwd, "plugin", "list", "--json");
  if (result.status !== 0) throw new Error(`plugin list failed:\n${result.output}`);
  let entries: unknown;
  try {
    entries = JSON.parse(result.output);
  } catch {
    throw new Error(`could not parse plugin list:\n${result.output}`);
  }
  if (!Array.isArray(entries)) throw new Error(`could not parse plugin list:\n${result.output}`);
  return entries as PluginEntry[];
}

/** Reads the install from Cotal's home, which no project's settings cover, so a project that turns the
 *  plugin off for itself does not fail a user-scope install that succeeded. */
function verify(name: string, scope: string, expectedVersion?: string): void {
  const match = listPlugins(cotalHome()).find((entry) => entry.id === `${name}@${MARKETPLACE}` && entry.scope === scope);
  const where = `${scope} scope`;
  if (!match) throw new Error(`plugin ${name}@${MARKETPLACE} (${where}) is not installed`);
  if (match.enabled !== true || (match as { errors?: unknown[] }).errors?.length)
    throw new Error(`plugin ${name}@${MARKETPLACE} (${where}) did not load: ${JSON.stringify({ enabled: match.enabled, errors: match.errors })}`);
  if (expectedVersion && !resolvedPluginCurrent(match, expectedVersion, name))
    throw new Error(`plugin ${name}@${MARKETPLACE} resolved payload does not match version ${expectedVersion}`);
}

function install(name: string, scope: string, expectedVersion?: string): void {
  writeMarketplace();
  const result = command("plugin", "install", `${name}@${MARKETPLACE}`, "--scope", scope);
  if (result.status !== 0 && !/already installed/i.test(result.output)) throw new Error(`plugin install failed (${name}):\n${result.output}`);
  if (/already installed/i.test(result.output)) {
    const update = command("plugin", "update", `${name}@${MARKETPLACE}`, "--scope", scope);
    if (update.status !== 0) throw new Error(`plugin update failed (${name}):\n${update.output}`);
  }
  verify(name, scope, expectedVersion);
}

/** Update existing registrations through Claude, including caches from an earlier Git marketplace.
 * Disabled installs stay disabled. Records for deleted projects cannot load and are left alone. A
 * local or project install the update does not reach (Claude Code can apply an update run in a folder
 * to an enclosing project that has its own install) does not stop the others: it is returned as a
 * warning naming its project and the command that removes it. A user-scope install must update. */
function refreshInstalls(name: string, entries: PluginEntry[], version: string): string[] {
  const warnings: string[] = [];
  for (const entry of entries) {
    const scope = entry.scope;
    if (scope !== "user" && scope !== "local" && scope !== "project")
      throw new Error(`cannot refresh ${name}@${MARKETPLACE} at ${String(scope)} scope; its administrator must update it`);
    const cwd = scope === "user" ? cotalHome() : entry.projectPath;
    if (typeof cwd !== "string") throw new Error(`${name}@${MARKETPLACE} (${scope} scope) has no project path`);
    if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) continue;
    if (resolvedPluginCurrent(entry, version, name)) continue;
    const where = scope === "user" ? "user scope" : `${scope} scope, ${cwd}`;
    const update = commandIn(cwd, "plugin", "update", `${name}@${MARKETPLACE}`, "--scope", scope);
    if (update.status !== 0) throw new Error(`plugin update failed (${name}, ${where}):\n${update.output}`);
    const current = listPlugins(cwd).find((candidate) => candidate.id === entry.id && candidate.scope === scope &&
      (scope === "user" || candidate.projectPath === entry.projectPath));
    if (current && resolvedPluginCurrent(current, version, name)) continue;
    const stale = `${name}@${MARKETPLACE} (${where}) did not load the updated plugin ${version}`;
    if (scope === "user") throw new Error(stale);
    warnings.push(`warning: ${stale}; to remove it, run \`claude plugin uninstall ${name}@${MARKETPLACE} --scope ${scope}\` in that directory`);
  }
  return warnings;
}

/** Check the resolved manifest and bytes. Folder-backed installs can retain an older record version. */
function resolvedPluginCurrent(entry: PluginEntry, version: string, name = "cotal"): boolean {
  const sourceRoot = name === "cotal" ? PACKAGE_ROOT : join(marketplaceDir(), name);
  const assets = name === "cotal" ? COTAL_ASSETS : [".claude-plugin", "skills"];
  const root = entry.readFromFolder ?? entry.installPath;
  if (typeof root !== "string") return false;
  try {
    const manifest = JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8")) as { version?: unknown };
    if (manifest.version !== version) return false;
    const generated = name === "cotal" ? pluginFiles(recordedPrograms()) : {};
    const same = (asset: string): boolean => {
      const source = join(sourceRoot, asset);
      const target = join(root, asset);
      const generatedText = generated[asset.replaceAll("\\", "/")];
      if (generatedText !== undefined) return readFileSync(target).equals(Buffer.from(generatedText));
      if (statSync(source).isDirectory()) return readdirSync(source).every((name) => same(join(asset, name)));
      if (asset === join(".claude-plugin", "plugin.json")) {
        const expected = JSON.parse(readFileSync(source, "utf8")) as Record<string, unknown>;
        return JSON.stringify({ ...expected, version }) === JSON.stringify(manifest);
      }
      return readFileSync(source).equals(readFileSync(target));
    };
    return assets.every(same) && (name !== "cotal" || readFileSync(join(root, "dist", CLI_RECORD))
      .equals(readFileSync(join(marketplaceDir(), "cotal", "dist", CLI_RECORD))));
  } catch {
    return false;
  }
}

const unreadable = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT";

/** The version a current `cotal` copy carries for `release`: the materialized marketplace manifest's, when it is for this
 *  release. Undefined when there is no copy for this release, which the refresh then writes; null when it cannot be read. */
function expectedCotalVersion(release: string): string | undefined | null {
  try {
    const { version } = JSON.parse(readFileSync(join(marketplaceDir(), "cotal", ".claude-plugin", "plugin.json"), "utf8")) as { version?: unknown };
    return typeof version === "string" && version.startsWith(`${release}+`) ? version : undefined;
  } catch (error) { return unreadable(error) ? null : undefined; }
}

/** One recorded install: true when stale or its files are missing, false when current or for a deleted project, undefined
 *  when its project or copy cannot be read. */
function entryOwed(name: string, entry: PluginEntry, release: string): boolean | undefined {
  if (entry.scope !== "user") {
    if (typeof entry.projectPath !== "string") return undefined;
    try { if (!statSync(entry.projectPath, { throwIfNoEntry: false })?.isDirectory()) return false; } catch { return undefined; }
  }
  const root = entry.readFromFolder ?? entry.installPath;
  if (typeof root !== "string") return true;
  try { readdirSync(root); } catch (error) { return unreadable(error) ? undefined : true; }
  const version = name === "cotal" ? expectedCotalVersion(release) : release;
  if (version === null) return undefined;
  return version === undefined || !resolvedPluginCurrent(entry, version, name);
}

/** Whether the plugin refresh has work to do, from Claude's records and the installed bytes alone: it starts no process,
 *  writes nothing and takes no lock. Any install it cannot read makes the answer undefined, so nothing is rewritten blind. */
function pluginRefreshOwed({ version }: ConnectorStatusInput): boolean | undefined {
  try {
    const records = installedPluginRecords();
    let owed = false;
    for (const name of ["cotal", "cotal-skills"]) {
      const entries = records[`${name}@${MARKETPLACE}`];
      if (entries === undefined) continue;
      if (!Array.isArray(entries)) return undefined;
      for (const entry of entries) {
        if (!entry || typeof entry !== "object") return undefined;
        const answer = entryOwed(name, entry as PluginEntry, version);
        if (answer === undefined) return undefined;
        owed ||= answer;
      }
    }
    return owed;
  } catch { return undefined; }
}

/** Removes the per-project installs of the `cotal` plugin that earlier releases made, once the user-scope
 *  install covers every project. Each is removed from its own project, where Claude Code keeps its
 *  record. A project path that is no longer a directory has no settings left to enable the plugin, so
 *  its record is left as it is. A project Claude Code cannot change does not stop the others; setup
 *  then fails naming each one. Returns how many it removed. */
function retireProjectInstalls(entries: PluginEntry[] = listPlugins()): number {
  let removed = 0;
  const failed: string[] = [];
  for (const entry of entries) {
    if (entry.id !== `cotal@${MARKETPLACE}` || entry.scope !== "local" || typeof entry.projectPath !== "string") continue;
    if (!statSync(entry.projectPath, { throwIfNoEntry: false })?.isDirectory()) continue;
    const result = commandIn(entry.projectPath, "plugin", "uninstall", `cotal@${MARKETPLACE}`, "--scope", "local");
    if (result.status === 0) removed += 1;
    else failed.push(`${entry.projectPath}: ${result.output}`);
  }
  if (failed.length)
    throw new Error(
      `cotal@${MARKETPLACE} is installed at user scope, but ${failed.length} earlier per-project install${failed.length === 1 ? "" : "s"} could not be removed. In each directory, run \`claude plugin uninstall cotal@${MARKETPLACE} --scope local\`:\n${failed.join("\n")}`,
    );
  return removed;
}


/** Whether the account turned the `cotal` plugin off in Claude Code's user settings, which a user-scope
 *  install would turn back on. */
function offForAccount(): boolean {
  const path = join(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude"), "settings.json");
  if (!existsSync(path)) return false;
  const settings = JSON.parse(readFileSync(path, "utf8")) as { enabledPlugins?: Record<string, unknown> };
  return settings.enabledPlugins?.[`cotal@${MARKETPLACE}`] === false;
}

/** Before 0.92.1 setup installed the `cotal` plugin per project, at local scope, and the refresh updates
 *  each install where it is, so a machine set up then and kept current with `cotal update` stayed
 *  local-only: the plugin was missing in every other folder. When no user-scope or administrator install
 *  exists, install it for the account as setup does, and retire the per-project installs that had it on
 *  in their own project. One turned off in its project stays, so it keeps the plugin off there, and a
 *  project-scope record is that project's shared setting and is left alone. An account that turned the
 *  plugin off keeps its per-project installs as they are. */
function promotableInstalls(installs: PluginEntry[]): PluginEntry[] {
  if (!installs.some((entry) => entry.scope === "local") || installs.some((entry) => entry.scope !== "local" && entry.scope !== "project") || offForAccount()) return [];
  return installs.filter((entry) => {
    const project = entry.projectPath;
    if (entry.scope !== "local" || typeof project !== "string" || !statSync(project, { throwIfNoEntry: false })?.isDirectory()) return false;
    // `enabled` is reported for the folder the list runs in, so ask each project about its own install.
    return listPlugins(project).some((own) => own.id === entry.id && own.scope === "local" && own.projectPath === project && own.enabled === true);
  });
}

function protectedPromotion(on: PluginEntry[]): string[] {
  if (!on.length) return [];
  const paths = [join(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude"), "settings.json"),
    ...on.map((entry) => join(entry.projectPath as string, ".claude", "settings.local.json"))];
  return paths.filter(isConfigProtected).map((path) => protectedClaudeConfig(path, "The Claude Code plugin scope"));
}

function promoteLocalOnly(on: PluginEntry[], version: string): number | undefined {
  if (!on.length) return undefined;
  install("cotal", "user", version);
  return retireProjectInstalls(on);
}

/** The installed Claude Code plugins, or undefined when Claude cannot be launched or queried (both of
 *  which status renders as "unknown" rather than "absent"). ONE spawn serves both rows. */
function pluginList(): PluginEntry[] | undefined {
  try {
    const result = command("plugin", "list", "--json");
    if (result.status !== 0) return undefined;
    const parsed: unknown = JSON.parse(result.output || "[]");
    return Array.isArray(parsed) ? (parsed as PluginEntry[]) : undefined;
  } catch {
    return undefined;
  }
}

/** The skills plugin vs the running CLI release, by the SAME predicate `verify` enforces after an
 *  install (id, scope, enabled, errors, version), so status never blesses a plugin the installer would
 *  reject. Stale, missing and broken all name the scoped remedy, or the owning home's choices when the
 *  shared profile belongs to another Cotal home. */
function skillsRow(entries: PluginEntry[] | undefined, { version, skillsRemedy }: ConnectorStatusInput): ConnectorStatusRow {
  const row = (state: ConnectorStatusRow["state"], text: string): ConnectorStatusRow => ({ label: "Claude skills", state, text });
  if (entries === undefined) return row("off", "unknown");
  const match = entries.find((entry) => entry.id === `cotal-skills@${MARKETPLACE}` && entry.scope === "user");
  // The remedy refuses while the shared profile points at another home, so name that home's choices.
  const foreign = (): string | undefined => {
    try {
      return foreignRegistration();
    } catch {
      return undefined;
    }
  };
  if (!match || match.enabled === false) return row("off", `not installed · ${foreign() ?? skillsRemedy}`);
  const errors = (match.errors ?? match.error) as unknown;
  if (Array.isArray(errors) ? errors.length > 0 : Boolean(errors)) return row("error", `load error · ${foreign() ?? skillsRemedy}`);
  if (resolvedPluginCurrent(match, version, "cotal-skills")) return row("ok", "current");
  const owner = foreign();
  if (owner) return row("warn", owner);
  const drift = typeof match.version !== "string" ? "" : match.version === version ? `v${version} payload differs · ` : `v${match.version} ≠ v${version} · `;
  return row("warn", `${drift}stale · ${skillsRemedy}`);
}

/** The `cotal` plugin against the installed payload Claude resolves, including older cached installs. */
function pluginRow(entries: PluginEntry[] | undefined, { version }: ConnectorStatusInput): ConnectorStatusRow {
  const row = (state: ConnectorStatusRow["state"], text: string): ConnectorStatusRow => ({ label: "Claude plugin", state, text });
  const update = "run `cotal update`, then reopen Claude Code";
  const releaseOf = (installed: unknown) => {
    const release = typeof installed === "string" ? installed.split("+")[0] : undefined;
    return release && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(release) ? release : undefined;
  };
  const stale = (installed: unknown, remedy = update, recorded = false) => {
    const release = releaseOf(installed);
    const drift = release && release !== version ? `${recorded ? "recorded " : ""}v${release} ≠ v${version} · ` : "";
    return row("warn", `${drift}stale${remedy ? ` · ${remedy}` : ""}`);
  };
  const installs = entries?.filter((entry) => entry.id === `cotal@${MARKETPLACE}`);
  let blocked: ReturnType<typeof protectedMarketplaceCause>;
  try { blocked = protectedMarketplaceCause("cotal update"); } catch (error) { return row("error", (error as Error).message); }
  const fileRemedy = blocked?.nonDirectory ? blocked.message : undefined;
  if (!installs?.length) {
    const absent = () => row("off", entries === undefined ? "unknown" : "not installed");
    if (entries !== undefined && !fileRemedy) return absent();
    let recorded: unknown;
    try { recorded = installedPluginRecords()[`cotal@${MARKETPLACE}`]; } catch { return absent(); }
    if (!Array.isArray(recorded) || !recorded.length) return absent();
    if (fileRemedy) return stale((recorded[0] as PluginEntry | undefined)?.version, fileRemedy, true);
    // No listing: a stale release is shown with no remedy, since a later automatic pass retries the refresh, and a
    // failed listing alone does not prove Claude is missing; anything short of a proven stale release is unknown.
    const materialized = releaseOf(cotalPluginManifestVersion());
    const release = materialized ?? releaseOf((recorded[0] as PluginEntry | undefined)?.version);
    return release && release !== version ? stale(release, "", !materialized) : row("off", "unknown");
  }
  if (fileRemedy) return stale(installs[0]?.version, fileRemedy);
  if (installs.some((entry) => (Array.isArray(entry.errors) ? entry.errors.length > 0 : Boolean(entry.errors ?? entry.error))))
    return row("error", "load error · run `cotal setup`");
  try {
    const protectedScope = protectedPromotion(promotableInstalls(installs));
    if (protectedScope.length) return row("warn", protectedScope.join(" "));
  } catch (error) { return row("error", (error as Error).message); }
  const materialized = cotalPluginManifestVersion();
  if (!materialized || !materialized.startsWith(`${version}+`)) return stale(materialized ?? installs[0]?.version);
  const active = installs.filter((entry) => entry.scope === "user" || typeof entry.projectPath !== "string" ||
    statSync(entry.projectPath, { throwIfNoEntry: false })?.isDirectory());
  if (active.some((entry) => !resolvedPluginCurrent(entry, materialized)))
    return stale(undefined);
  if (installs.some((entry) => entry.scope === "user")) return row("ok", "current (user scope)");
  return row("ok", `current (${installs.length} install${installs.length === 1 ? "" : "s"})`);
}

function cotalPluginManifestVersion(): string | undefined {
  try {
    const { version } = JSON.parse(readFileSync(join(marketplaceDir(), "cotal", ".claude-plugin", "plugin.json"), "utf8")) as { version?: unknown };
    return typeof version === "string" ? version : undefined;
  } catch {
    return undefined;
  }
}

/** Cotal's entry in Claude Desktop's config, where Desktop is installed. It must run the server setup
 *  materialized, and for a signed-in selected space the row names the hosted connector instead. */
function desktopRow(signedIn?: SignedInSpace): ConnectorStatusRow | undefined {
  const path = desktopConfigPath();
  if (!path || !existsSync(dirname(path))) return undefined;
  const row = (state: ConnectorStatusRow["state"], text: string): ConnectorStatusRow => ({ label: "Claude Desktop", state, text });
  let entry: unknown;
  let clash = "";
  try {
    entry = readDesktopEntry(path);
    if (desktopNameClash(path)) clash = " A server named cotal in Claude Desktop's config uses the same name as the Claude Code plugin.";
    if (entry !== undefined && !desktopEntryCurrent(path, desktopEntry(expectedNode())) && isConfigProtected(path))
      return row("warn", protectedClaudeConfig(path, "The Claude Desktop MCP entry"));
  } catch (e) {
    return row("error", (e as Error).message);
  }
  if (signedIn) return entry === undefined ? row("off", hostedConnector(signedIn)) : row("warn", `added, but Desktop ${hostedConnector(signedIn)}${clash}`);
  if (entry === undefined) return row(clash ? "warn" : "off", clash ? `not added.${clash}` : "not added · run `cotal setup`");
  const server = (entry as { args?: unknown }).args;
  const expected = join(marketplaceDir(), "cotal", "dist", "seat.cjs");
  if (!Array.isArray(server) || server[0] !== expected || !existsSync(expected)) return row("warn", `stale · run \`cotal setup\`${clash}`);
  return row(clash ? "warn" : "ok", `added${clash}`);
}

/** Whether setup may copy a server entry into the cotal config: the config reader must accept it
 *  ({@link mcpServerProblem}), or every spawn would be refused. That config holds secrets only as
 *  `${VAR}` references, and literal text cannot be told apart from a secret, so every `env` and
 *  `headers` value must be references and nothing else. */
function copyable(name: string, spec: unknown): spec is McpServerSpec {
  if (mcpServerProblem(name, spec) !== undefined) return false;
  const { env, headers } = spec as McpServerSpec;
  return [env, headers].every((values) => values === undefined || Object.values(values).every((v) => v.replace(ENV_REFERENCE, "") === ""));
}

// All handoffs in one setup run share a single Claude session: the first spawn pins a generated UUID
// (--session-id), later spawns --resume it, so Claude keeps the context of earlier failures. stdio is
// inherited, so pinning our own id is the only way to find the session again.
let assistSession: string | undefined;

function materializeSkills({ skillsDir, version, stateDir }: ConnectorSkillsSetupInput): void {
  const manifestRoot = join(PACKAGE_ROOT, "skills-plugin");
  if (!existsSync(join(manifestRoot, ".claude-plugin", "plugin.json"))) throw new Error("Claude skills plugin manifest is missing");
  const payload = join(stateDir, `.claude-skills-payload.${process.pid}`);
  rmSync(payload, { recursive: true, force: true });
  try {
    // Created here, never adopted, like the marketplace staging directory.
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(payload);
    cpSync(join(manifestRoot, ".claude-plugin"), join(payload, ".claude-plugin"), { recursive: true, dereference: true });
    cpSync(skillsDir, join(payload, "skills"), { recursive: true, dereference: true });
    materialize("cotal-skills", payload, [".claude-plugin", "skills"], version);
  } finally {
    rmSync(payload, { recursive: true, force: true });
  }
}

/** Late discovery uses the boot installer without blocking the Manager's other requests. */
function installMachineWake(cotal: readonly string[], machineWakeClaude?: string, resolvedPath?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      import(workerData.module).then(async ({ claudeSetupProvider }) => {
        const result = await claudeSetupProvider.connector.run({ cotal: workerData.cotal, machineHost: true });
        parentPort.postMessage({ result });
      }).catch(error => parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) }));
    `, { eval: true, workerData: { module: import.meta.url, cotal, machineWakeClaude, ...(resolvedPath !== undefined ? { resolvedPath } : {}) } });
    worker.once("message", (reply: { result: string } | { error: string }) => {
      if ("error" in reply) reject(new Error(reply.error));
      else resolve(reply.result);
    });
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`Claude setup worker exited before reporting a result (${code})`)));
  });
}

export const claudeSetupProvider: ConnectorSetupProvider = {
  kind: "connector-setup",
  name: "claude",
  requires: ["claude"],
  available: path => setupPath.run(path, claudeAvailable),
  connector: {
    name: "claude-plugin",
    title: "Install the Claude Code plugin",
    explain: "Installs Cotal messaging for Claude Code, including supported local sessions in Desktop's Code tab. For spaces without user sign-in, setup can also add Cotal to Claude Desktop chat. Reopen Claude after setup.",
    context: [DOCS_URL],
    run({ cotal, chatNode, signedIn, machineHost, resolvedBinaries, resolvedPath }) {
      if (machineHost && claudeUserMcpServers().cotal !== undefined) return "user MCP entry cotal already declared";
      if (machineHost && isMainThread) return installMachineWake(cotal, resolvedBinaries?.claude, resolvedPath);
      return setupPath.run(resolvedPath, () => withPluginLock(() => {
        if (machineHost && claudeUserMcpServers().cotal !== undefined) return "user MCP entry cotal already declared";
        assertRegistrationHome();
        if (machineHost && offForAccount()) throw new Error(`Enable the Cotal plugin with \`claude plugin enable cotal@${MARKETPLACE}\` before registering the wake channel.`);
        const programs = { cotal, node: chatNode?.() };
        const version = materializeCotal(programs);
        install("cotal", "user", version);
        const entry = registerUserServer(hostNode(programs));
        if (machineHost) return entry;
        // Desktop first: a per-project install that cannot be removed fails the step after it.
        const app = desktop(hostNode(programs), true, signedIn);
        const removed = retireProjectInstalls();
        const replaced = removed ? `, replacing ${removed} project install${removed === 1 ? "" : "s"}` : "";
        return `cotal@${MARKETPLACE} (user scope${replaced}); ${entry}${app ? `; ${app}` : ""}`;
      }));
    },
  },
  refresh: {
    name: "claude-plugin-refresh",
    title: "Refresh the Claude Code plugin",
    explain: "Rewrites the copy of the Cotal plugin that Claude Code sessions load, and Cotal's entry in Claude Desktop, for this release.",
    context: [DOCS_URL],
    run({ cotal, chatNode, skills }) {
      const installed = installedPluginForRefresh();
      const path = desktopConfigPath();
      if (!installed && (path === undefined || readDesktopEntry(path) === undefined)) return "not installed";
      const blocked = protectedMarketplaceCause("cotal update");
      if (blocked) {
        const integration = installed === "cotal-skills" ? "Claude skills refresh" : "Claude integration refresh";
        throw new ConnectorRefreshDeferredError("marketplace-protected", `${integration} deferred because ${blocked.message}`);
      }
      const protectedDir = [dirname(claudeUserMcpPath()), pluginCacheDir()]
        .find((dir) => isConfigProtected(join(dir, ".cotal-setup.lock")));
      if (protectedDir) {
        const integration = installed === "cotal-skills" ? "Claude skills refresh" : "Claude integration refresh";
        throw new ConnectorRefreshDeferredError("config-protected", `${integration} deferred because ${protectedDir} is read-only. Make that directory writable and searchable, then run \`cotal update\`.`);
      }
      // A deferral changes nothing, so it is decided before the locks create their directories.
      if (installed && claudeMissing()) throw executableMissing();
      // Re-read installed state under the mutation locks before changing any integration.
      return withPluginLock(() => {
        const entries = installedForRefresh();
        const installs = entries.filter((entry) => entry.id === `cotal@${MARKETPLACE}`);
        const skillInstalls = entries.filter((entry) => entry.id === `cotal-skills@${MARKETPLACE}`);
        const path = desktopConfigPath();
        const app = path !== undefined && readDesktopEntry(path) !== undefined;
        if (!installs.length && !skillInstalls.length && !app) return "not installed";
        assertRegistrationHome();
        if (skillInstalls.length && !skills) throw new Error("current skills are required to refresh the installed Claude skills plugin");
        const programs = { cotal, node: installs.length || app ? chatNode?.() : undefined };
        const version = installs.length || app ? materializeCotal(programs) : undefined;
        if (skillInstalls.length) materializeSkills(skills!);
        if (installs.length || skillInstalls.length) writeMarketplace();
        const parts: string[] = [];
        if (installs.length) {
          const promotable = promotableInstalls(installs);
          const deferred = protectedPromotion(promotable);
          const promoted = deferred.length ? undefined : promoteLocalOnly(promotable, version!);
          const current = promoted === undefined ? installs : listPlugins().filter((entry) => entry.id === `cotal@${MARKETPLACE}`);
          const warnings = refreshInstalls("cotal", current, version!);
          if (promoted !== undefined)
            parts.push(`cotal@${MARKETPLACE} (user scope${promoted ? `, replacing ${promoted} project install${promoted === 1 ? "" : "s"}` : ""})`);
          parts.push(`cotal@${MARKETPLACE} ${version}; start a new Claude Code process to use the updated connector`, ...warnings);
          parts.push(...deferred, registerUserServer(hostNode(programs), true));
        }
        if (skillInstalls.length) {
          const warnings = refreshInstalls("cotal-skills", skillInstalls, skills!.version);
          parts.push(`cotal-skills@${MARKETPLACE} ${skills!.version}`, ...warnings);
        }
        const desktopText = app ? desktop(hostNode(programs), false) : undefined;
        if (desktopText) parts.push(desktopText);
        return parts.join("; ");
      });
    },
  },
  skills: {
    name: "claude-skills-plugin",
    title: "Add Cotal's skills to Claude Code",
    explain: "Installs Cotal's authored skills as a Claude Code plugin.",
    context: [DOCS_URL],
    run(input) {
      return withPluginLock(() => {
        assertRegistrationHome();
        materializeSkills(input);
        install("cotal-skills", "user", input.version);
        return `cotal-skills@${MARKETPLACE} (user scope)`;
      });
    },
  },
  mcpServers: {
    name: "claude-mcp-servers",
    title: "Share your MCP servers with spawned sessions",
    explain:
      "A spawned Claude Code session gets the cotal tools plus the MCP servers your own sessions load. Each spawn starts its own copy of every shared server, so on a small machine remove the heavy ones from the cotal config or spawn with --share-tools none.",
    context: [DOCS_URL],
    run({ seed }) {
      const installed = Object.entries(claudeUserMcpServers());
      const shared = Object.fromEntries(installed.filter((entry): entry is [string, McpServerSpec] => copyable(...entry)));
      const left = installed.filter((entry) => !copyable(...entry)).map(([name]) => name);
      const path = globalConfigPath();
      // An empty list is recorded too: a later setup keeps whatever list the first run wrote.
      if (!seed(shared)) return `kept the list ${path} already declares`;
      const parts = [`${Object.keys(shared).join(", ") || "none"} via ${path}`];
      if (left.length)
        parts.push(`not shared: ${left.join(", ")} (setup copies a server only when it is well formed and its env and headers values are all \${VAR} references; add it to ${path} by hand to share it)`);
      return parts.join("; ");
    },
  },
  assist: {
    title: "Claude",
    run(prompt) {
      const sessionArgs = assistSession ? ["--resume", assistSession] : ["--session-id", (assistSession = randomUUID())];
      const child = spawn(claudeCommand(), [prompt, "--permission-mode", "auto", ...sessionArgs], { stdio: "inherit" });
      return new Promise<void>((resolve, reject) => {
        child.on("exit", () => resolve());
        child.on("error", reject);
      });
    },
  },
  refreshOwed: pluginRefreshOwed,
  status(input) {
    const plugins = setupPath.run(input.resolvedPath, pluginList);
    const app = desktopRow(input.signedIn);
    const installed = plugins?.some((entry) => entry.id === `cotal@${MARKETPLACE}`) ?? false;
    return [
      { ...pluginRow(plugins, input), action: "connector" },
      { ...userServerRow(installed), action: "connector" },
      ...(app ? [app] : []), skillsRow(plugins, input),
    ];
  },
};

registry.register(claudeSetupProvider);
