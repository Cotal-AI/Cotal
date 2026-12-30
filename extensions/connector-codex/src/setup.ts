/**
 * `cotal setup` for Codex: materialize the Cotal plugin into a local marketplace under the Cotal
 * home and install it with Codex's own plugin commands. The plugin carries one stdio server, the
 * personal conversation server in `dist/personal.js`, which Codex starts once per conversation.
 */
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireLockAsync, registry, type ConnectorSetupInput, type ConnectorSetupProvider, type ConnectorStatusInput, type ConnectorStatusRow } from "@cotal-ai/core";
import { isConfigProtected, isDirectoryProtected, setupCommandEnv } from "@cotal-ai/connector-core";
import { CLI_RECORD } from "./cli-record.js";
import { resolveSetupCodex, setupCodexAvailable, SetupCodexMissing } from "./setup-binary.js";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
export const MARKETPLACE = "cotal-mesh";
export const PLUGIN = "cotal";
/** What the plugin carries from this package's build. */
const ASSETS = ["dist/personal.js", "dist/docs-bundle.bin", "dist/docs-index.bin"] as const;
const DOCS_URL = "https://github.com/Cotal-AI/Cotal/blob/main/docs/connect-codex.mdx";
const MARKETPLACE_MANIFEST = ".agents/plugins/marketplace.json";
const marketplaceManifest = Buffer.from(`${JSON.stringify({
  name: MARKETPLACE,
  plugins: [{ name: PLUGIN, source: { source: "local", path: `./plugins/${PLUGIN}` }, policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity" }],
}, null, 2)}\n`);

function cotalHome(): string {
  if (process.env.COTAL_HOME) return process.env.COTAL_HOME;
  if (process.platform === "win32" && process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, "Cotal");
  return join(homedir(), ".cotal");
}

/** The local marketplace root Codex records. */
function codexMarketplaceDir(): string {
  return join(cotalHome(), "codex-plugin");
}

function codexHome(): string {
  return resolve(process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"));
}

const pluginCache = () => join(codexHome(), "plugins", "cache", MARKETPLACE, PLUGIN);

/** What the plugin's files name: the CLI, and the Node that runs the plugin's server when it isn't the CLI's. */
interface Programs { readonly cotal: ConnectorSetupInput["cotal"]; readonly node?: string }

/** The files the plugin holds beyond the built assets, bound to one Node by absolute path: Codex starts
 *  a plugin server with a minimal PATH. */
function pluginFiles({ cotal, node = cotal[0] }: Programs, version: string): Record<string, string> {
  if (!node) throw new Error("the Cotal CLI record has no Node executable");
  return {
    ".codex-plugin/plugin.json": `${JSON.stringify({
      name: PLUGIN, version, description: "Connect this Codex conversation to a Cotal mesh after you approve its permissions.",
      homepage: DOCS_URL, mcpServers: "./.mcp.json",
    }, null, 2)}\n`,
    // `cwd` is the installed plugin root, so the relative entry resolves there. CODEX_HOME is
    // forwarded so the server reads the same Codex home as the conversation it serves. Its tools may run
    // beside each other and beside a shell command, which would hold them back otherwise.
    ".mcp.json": `${JSON.stringify({ mcpServers: { cotal: { command: node, args: ["./dist/personal.js"], cwd: ".", env_vars: ["CODEX_HOME"], supports_parallel_tool_calls: true } } }, null, 2)}\n`,
    [`dist/${CLI_RECORD}`]: `${JSON.stringify({ argv: cotal })}\n`,
  };
}

/** This release, then a digest of every file the plugin holds, so a stale install is visible. */
function pluginVersion(files: Readonly<Record<string, string>>): string {
  const hash = createHash("sha256");
  for (const asset of ASSETS) {
    const path = join(PACKAGE_ROOT, asset);
    if (!existsSync(path)) throw new Error(`plugin asset missing: ${path}; build the Codex connector`);
    const bytes = readFileSync(path);
    hash.update(`${asset}\0${bytes.length}\0`).update(bytes);
  }
  for (const [path, text] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) hash.update(`${path}\0${text.length}\0`).update(text);
  const release = (JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as { version: string }).version;
  return `${release}+${hash.digest("hex").slice(0, 12)}`;
}

/** Compare known setup outputs by content, since Codex can replace an unchanged file. */
function snapshotFile(path: string): Buffer | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path) : undefined;
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

/** Write the marketplace and the plugin, replacing an earlier copy whole. */
function materializeCodexPlugin(programs: Programs, version: string, wrote?: ConnectorSetupInput["wrote"]): string[] {
  const market = codexMarketplaceDir();
  const plugins = join(market, "plugins");
  mkdirSync(plugins, { recursive: true });
  const files = pluginFiles(programs, version);
  const dest = join(plugins, PLUGIN);
  const paths = [...ASSETS, ...Object.keys(files)];
  const before = wrote ? paths.map((path) => snapshotFile(join(dest, path))) : [];
  const staging = `${dest}.staging.${process.pid}`;
  const old = `${dest}.old.${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  for (const asset of ASSETS) {
    mkdirSync(join(staging, asset, ".."), { recursive: true });
    cpSync(join(PACKAGE_ROOT, asset), join(staging, asset));
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(staging, path, ".."), { recursive: true });
    writeFileSync(join(staging, path), text);
  }
  if (existsSync(dest)) renameSync(dest, old);
  renameSync(staging, dest);
  if (wrote) for (const [i, path] of paths.entries()) {
    const output = join(dest, path);
    if (!before[i]?.equals(readFileSync(output))) wrote("Codex marketplace plugin file", output);
  }
  rmSync(old, { recursive: true, force: true });
  mkdirSync(join(market, ".agents", "plugins"), { recursive: true });
  const manifest = join(market, MARKETPLACE_MANIFEST);
  const previousManifest = wrote ? snapshotFile(manifest) : undefined;
  writeFileSync(manifest, marketplaceManifest);
  if (wrote && !previousManifest?.equals(marketplaceManifest)) wrote("Codex marketplace manifest", manifest);
  return paths;
}

/** Codex can still list an installed version with missing or damaged plugin files. */
function cachedPluginMatches(dir: string, programs: Programs, version: string): boolean {
  return Object.entries(pluginFiles(programs, version)).every(([path, text]) =>
    snapshotFile(join(dir, path))?.equals(Buffer.from(text))) &&
    ASSETS.every(path => snapshotFile(join(dir, path))?.equals(readFileSync(join(PACKAGE_ROOT, path))));
}

/** Allow Codex command output beyond spawnSync's default 1 MiB buffer. */
const CODEX_OUTPUT_LIMIT = 64 * 1024 * 1024;

function runCodex(path: string, resolvedPath: string | undefined, ...args: string[]): { status: number | null; output: string } {
  const r = spawnSync(path, args, { env: setupCommandEnv(resolvedPath), encoding: "utf8", maxBuffer: CODEX_OUTPUT_LIMIT, timeout: 60_000, killSignal: "SIGKILL", windowsHide: true });
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code;
    if (code === "ENOBUFS") throw new Error(`codex ${args.join(" ")} printed more than ${CODEX_OUTPUT_LIMIT} bytes`);
    throw new Error(`codex ${args.join(" ")} could not run: ${r.error.message}`, { cause: r.error });
  }
  return { status: r.status, output: codexOutput(r.stdout, r.stderr) };
}

type Codex = (...args: string[]) => ReturnType<typeof runCodex>;

function codexOutput(stdout: string | null, stderr: string | null): string {
  return `${stdout ?? ""}${stderr ?? ""}`.split("\n").filter((l) => l && !/^WARNING: proceeding/.test(l)).join("\n");
}

function runSetupCommand(path: string, profile: string | undefined, resolvedPath: string | undefined, ...args: string[]): Promise<ReturnType<Codex>> {
  const env = setupCommandEnv(resolvedPath);
  return new Promise((resolve, reject) => {
    execFile(path, args, {
      maxBuffer: CODEX_OUTPUT_LIMIT, timeout: 60_000, killSignal: "SIGKILL", windowsHide: true,
      ...(profile === undefined ? { env } : { cwd: profile, env: { ...env, CODEX_HOME: profile } }),
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") {
        reject(new Error(`codex ${args.join(" ")} could not run: ${error.message}`, { cause: error }));
      } else resolve({ status: error ? Number(error.code) : 0, output: codexOutput(stdout, stderr) });
    });
  });
}

function assertWritableConfig(home: string): void {
  const config = join(home, "config.toml");
  if (isConfigProtected(config)) throw new Error(`Codex configuration is read-only: ${config}. Make it writable before changing the Codex plugin.`);
}

/** Record the marketplace and install the plugin through Codex. */
async function install(codex: (...args: string[]) => Promise<ReturnType<Codex>>, home: string, version: string, paths: readonly string[], wrote?: ConnectorSetupInput["wrote"]): Promise<void> {
  const config = join(home, "config.toml");
  const cache = join(home, "plugins", "cache", MARKETPLACE, PLUGIN, version);
  // Codex owns these writes and does not return a list of paths. Compare only known outputs.
  const outputs = wrote ? [config, ...paths.map((path) => join(cache, path))] : [];
  const before = outputs.map(snapshotFile);
  const reportWrites = () => {
    if (!wrote) return;
    for (const [i, path] of outputs.entries()) {
      const previous = before[i];
      const now = snapshotFile(path);
      if (now && !previous?.equals(now)) {
        wrote(path === config ? "Codex configuration" : "Codex cached plugin file", path);
      }
      before[i] = now;
    }
  };
  const marketplace = registeredMarketplace(await codex("plugin", "marketplace", "list", "--json"));
  if (marketplaceRegistrationStale(marketplace)) {
    // Codex refuses to add a source over a `cotal-mesh` from another one, such as this
    // repository's Claude Code marketplace added by `codex plugin marketplace add`.
    if (marketplace) {
      const removed = await codex("plugin", "marketplace", "remove", MARKETPLACE);
      reportWrites();
      if (removed.status !== 0) throw new Error(`codex plugin marketplace remove failed:\n${removed.output}`);
    }
    const added = await codex("plugin", "marketplace", "add", codexMarketplaceDir());
    reportWrites();
    if (added.status !== 0) throw new Error(`codex plugin marketplace add failed:\n${added.output}`);
  }
  const added = await codex("plugin", "add", `${PLUGIN}@${MARKETPLACE}`);
  reportWrites();
  if (added.status !== 0) throw new Error(`codex plugin add failed:\n${added.output}`);
}

/** Codex installs plugin versions in its native cache. An absent cache needs no executable; an
 * existing or unreadable one must not hide an integration the upgrade cannot verify. */
function hasCachedPlugin(): boolean {
  try {
    return readdirSync(pluginCache()).length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error("Codex plugin cache could not be read", { cause: error });
  }
}

/** An installed entry already supplies Codex's enablement preference. `plugin add` would rewrite
 * it (even re-enabling a disabled plugin), so refresh only publishes the Cotal cache directory. */
function refreshCache(cache: string, version: string): void {
  const scratch = mkdtempSync(join(dirname(cache), ".cotal-refresh-"));
  const next = join(scratch, "next");
  const previous = join(scratch, "previous");
  let keepBackup = false;
  try {
    cpSync(join(codexMarketplaceDir(), "plugins", PLUGIN), join(next, version), { recursive: true });
    renameSync(cache, previous);
    try { renameSync(next, cache); }
    catch (error) {
      keepBackup = true;
      renameSync(previous, cache);
      keepBackup = false;
      throw error;
    }
  } finally {
    if (!keepBackup) rmSync(scratch, { recursive: true, force: true });
  }
}

/** Ask Codex which local marketplace its existing config loads, without rewriting the TOML. */
function configuredMarketplace(codex: Codex): string | undefined {
  return registeredMarketplace(codex("plugin", "marketplace", "list", "--json"));
}

/** The root Codex lists for the Cotal marketplace in `codex plugin marketplace list --json`. */
function registeredMarketplace(listed: ReturnType<Codex>): string | undefined {
  if (listed.status !== 0) throw new Error(`codex plugin marketplace list failed:\n${listed.output}`);
  const { marketplaces } = JSON.parse(listed.output) as { marketplaces: { name: string; root: string }[] };
  return marketplaces.find((entry) => entry.name === MARKETPLACE)?.root;
}

function marketplaceRegistrationStale(marketplace: string | undefined): boolean {
  const desired = codexMarketplaceDir();
  return !marketplace || (existsSync(desired) ? realpathSync(desired) : resolve(desired)) !== realpathSync(marketplace);
}

function protectedRegistration(config: string): string {
  return `Codex marketplace ${MARKETPLACE} was not repointed to ${codexMarketplaceDir()} because ${config} is read-only. Make that file writable, then run \`cotal update\`.`;
}

// Scope checks to the local marketplace so Codex does not fetch the remote curated catalog.
export const COTAL_PLUGIN_LIST = ["plugin", "list", "--marketplace", MARKETPLACE] as const;

/** The version and state Codex lists for the installed plugin. */
function installedPlugin(listed: ReturnType<Codex>): { version: string; disabled: boolean } | undefined {
  if (listed.status !== 0) throw new Error(`codex plugin list failed:\n${listed.output}`);
  const row = listed.output.split("\n").find((line) => line.startsWith(`${PLUGIN}@${MARKETPLACE} `));
  if (!row) return undefined;
  const [, status, version] = row.split(/\s{2,}/);
  const states = status?.split(",").map((state) => state.trim());
  if (!version || !states?.includes("installed")) return undefined;
  return { version, disabled: states.includes("disabled") };
}

function missingMarketplace(listed: ReturnType<Codex>): string | undefined {
  if (listed.status === 0 || !listed.output.includes("Error: failed to load configured marketplace snapshot(s):")) return;
  return listed.output.match(/^- `cotal-mesh` at (.+): marketplace root does not contain a supported manifest$/m)?.[1];
}

/** Both Codex list commands fail before returning data when a marketplace root is missing. */
function repairMovedMarketplace(codex: Codex, previous: string): string | undefined {
  const desired = resolve(codexMarketplaceDir());
  const config = join(codexHome(), "config.toml");
  const remedy = `Restore the Cotal marketplace at ${previous}, then run \`cotal update\`.`;
  try {
    if (!isAbsolute(previous) || basename(previous) !== basename(desired) || resolve(previous) === desired ||
        lstatSync(previous, { throwIfNoEntry: false })) return remedy;
    const plugin = join(desired, "plugins", PLUGIN);
    if (!snapshotFile(join(desired, MARKETPLACE_MANIFEST))?.equals(marketplaceManifest) ||
        ![...ASSETS, ".codex-plugin/plugin.json", ".mcp.json", `dist/${CLI_RECORD}`].every((path) =>
          statSync(join(plugin, path), { throwIfNoEntry: false })?.isFile())) {
      return `${remedy} If you moved it, put the complete codex-plugin directory at ${desired} before running the update.`;
    }
    if (isConfigProtected(config)) return protectedRegistration(config);
    // Adding the same named local marketplace updates its source without changing plugin enablement.
    const added = codex("plugin", "marketplace", "add", desired);
    if (added.status !== 0) return `${remedy}\n${added.output}`;
  } catch (error) {
    return `${remedy}\n${(error as Error).message}`;
  }
}

function protectedMarketplaceCause(remedyCommand: string): { cause: string; remedy: string; nonDirectory?: true } | undefined {
  const market = codexMarketplaceDir();
  if (!isDirectoryProtected(market)) {
    const entry = statSync(market, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) return {
      cause: `${market} is not a directory`,
      remedy: `Move that entry aside to an unused path, then run \`${remedyCommand}\` again.`,
      nonDirectory: true,
    };
    return undefined;
  }
  try {
    const link = lstatSync(market, { throwIfNoEntry: false });
    if (link?.isSymbolicLink() && !statSync(market, { throwIfNoEntry: false })) {
      const target = readlinkSync(market);
      return {
        cause: `${market} is a symbolic link to a missing target (${target})`,
        remedy: `Restore the link's target or replace the broken link, then run \`${remedyCommand}\`.`,
      };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      return {
        cause: `${market} is a symbolic-link loop`,
        remedy: `Replace the broken link with a writable and searchable directory, then run \`${remedyCommand}\`.`,
      };
    }
  }
  return { cause: `${market} is read-only`, remedy: `Make that directory writable and searchable, then run \`${remedyCommand}\`.` };
}

async function withLock<T>(remedyCommand: "cotal setup" | "cotal update", run: () => T | Promise<T>): Promise<T> {
  const blocked = protectedMarketplaceCause(remedyCommand);
  if (blocked) throw new Error(`${blocked.cause}. ${blocked.remedy}`);
  const market = codexMarketplaceDir();
  mkdirSync(market, { recursive: true });
  const lock = await acquireLockAsync(join(market, ".setup.lock"), { label: "Codex plugin setup" });
  try { return await run(); } finally { lock.release(); }
}

type SetupTarget = ReturnType<typeof resolveSetupCodex> & { readonly profile?: string };

/** Install into the selected profile and verify it with the caller's filtered listing. */
export function installPersonalCodex(
  { cotal, chatNode, wrote, resolvedPath }: ConnectorSetupInput,
  target: SetupTarget,
  readVersion?: () => Promise<string | undefined>,
): Promise<string> {
  return withLock("cotal setup", async () => {
    const home = target.profile ?? codexHome();
    assertWritableConfig(home);
    const programs = { cotal, node: chatNode?.() };
    const version = pluginVersion(pluginFiles(programs, ""));
    const paths = materializeCodexPlugin(programs, version, wrote);
    const codex = runSetupCommand.bind(undefined, target.path, target.profile, resolvedPath);
    await install(codex, home, version, paths, wrote);
    const observed = readVersion ? await readVersion() : installedPlugin(await codex(...COTAL_PLUGIN_LIST))?.version;
    if (observed !== version) throw new Error(`Codex did not install ${PLUGIN}@${MARKETPLACE} ${version}`);
    return observed;
  });
}

function statusRow({ version, resolvedBinaries, resolvedPath }: ConnectorStatusInput): ConnectorStatusRow {
  const row = (state: ConnectorStatusRow["state"], text: string): ConnectorStatusRow => ({ label: "Codex plugin", state, text });
  let installed: ReturnType<typeof installedPlugin>;
  try {
    const blocked = protectedMarketplaceCause("cotal update");
    if (blocked?.nonDirectory && hasCachedPlugin()) return row("warn", `stale · ${blocked.cause}. ${blocked.remedy}`);
    const codex = runCodex.bind(undefined, resolveSetupCodex(resolvedBinaries?.codex, resolvedPath).path, resolvedPath);
    installed = installedPlugin(codex(...COTAL_PLUGIN_LIST));
    if (installed && marketplaceRegistrationStale(configuredMarketplace(codex))) {
      const config = join(codexHome(), "config.toml");
      if (isConfigProtected(config)) return row("warn", protectedRegistration(config));
    }
  } catch (e) { return row("error", (e as Error).message); }
  const remedy = "run `cotal setup` in a terminal, or see `cotal setup --help` for scripted setup";
  if (!installed) return row("off", `not installed · ${remedy}`);
  if (installed.disabled) return row("off", "disabled");
  return installed.version.startsWith(`${version}+`) ? row("ok", "current") : row("warn", `stale · ${remedy}`);
}

function readInstalledForRefresh(codex: Codex, allowRepair: boolean): { version: string; disabled: boolean } | string {
  if (!hasCachedPlugin()) return "not installed";
  try {
    let listed = codex(...COTAL_PLUGIN_LIST);
    // Codex's diagnostic identifies the failing registration even when no listing is available.
    const missing = missingMarketplace(listed);
    if (missing) {
      if (!allowRepair) {
        return `Codex marketplace ${MARKETPLACE} could not be refreshed. Restore the Cotal marketplace at ${missing}, then run \`cotal update\`.`;
      }
      const deferred = repairMovedMarketplace(codex, missing);
      if (deferred) return `Codex marketplace ${MARKETPLACE} could not be refreshed. ${deferred}`;
      listed = codex(...COTAL_PLUGIN_LIST);
      if (missingMarketplace(listed)) {
        return `Codex still cannot load marketplace ${MARKETPLACE}. Restore the Cotal marketplace at ${missing}, then run \`cotal update\`.`;
      }
    }
    return installedPlugin(listed) ?? "not installed";
  } catch (error) {
    if (process.platform === "win32" && ((error as Error).cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return "Codex not installed; cached plugin left unchanged";
    throw error;
  }
}

export const codexSetupProvider: ConnectorSetupProvider = {
  kind: "connector-setup",
  name: "codex",
  requires: ["codex"],
  ...(process.platform === "win32" ? {} : { available: setupCodexAvailable }),
  connector: {
    name: "codex-plugin",
    title: "Install the Codex plugin",
    explain: "Installs Cotal for your own Codex conversations: one asks to connect with cotal_connect, and you approve its permissions in Cotal. Start a new Codex conversation after setup.",
    context: [DOCS_URL],
    async run(input: ConnectorSetupInput) {
      const target = resolveSetupCodex(input.resolvedBinaries?.codex, input.resolvedPath);
      const version = await installPersonalCodex(input, target);
      const { path, source } = target;
      return `${PLUGIN}@${MARKETPLACE} ${version} using Codex from ${source}${path === "codex" ? "" : ` (${path})`}`;
    },
  },
  refresh: {
    name: "codex-plugin-refresh",
    title: "Refresh the Codex plugin",
    explain: "Rewrites the Cotal plugin that Codex conversations load for this release.",
    context: [DOCS_URL],
    run({ cotal, chatNode, resolvedBinaries, resolvedPath }: ConnectorSetupInput) {
      if (!hasCachedPlugin()) return "not installed";
      let codex: Codex;
      try { codex = runCodex.bind(undefined, resolveSetupCodex(resolvedBinaries?.codex, resolvedPath).path, resolvedPath); }
      catch (error) {
        if (error instanceof SetupCodexMissing) return "Codex not installed; cached plugin left unchanged";
        throw error;
      }
      const blocked = protectedMarketplaceCause("cotal update");
      if (blocked) {
        if (blocked.nonDirectory) return `Codex plugin refresh deferred because ${blocked.cause}. ${blocked.remedy}`;
        const installed = readInstalledForRefresh(codex, false);
        if (typeof installed === "string") {
          if (installed === "not installed" || installed.startsWith("Codex not installed")) return installed;
          const desired = resolve(codexMarketplaceDir());
          if (!installed.includes(`at ${desired},`)) return installed;
          return `Codex plugin refresh deferred because ${blocked.cause}. ${blocked.remedy}`;
        }
        return `Codex plugin refresh deferred because ${blocked.cause}. ${PLUGIN}@${MARKETPLACE} remains at ${installed.version}. ${blocked.remedy}`;
      }
      return withLock("cotal update", () => {
        const installed = readInstalledForRefresh(codex, true);
        if (typeof installed === "string") return installed;
        const programs = { cotal, node: chatNode?.() };
        const version = pluginVersion(pluginFiles(programs, ""));
        const cache = pluginCache();
        const needsRefresh = installed.version !== version || !cachedPluginMatches(join(cache, version), programs, version);
        if (needsRefresh && isConfigProtected(cache)) {
          return `Codex plugin refresh deferred because ${cache} is read-only. ${PLUGIN}@${MARKETPLACE} remains at ${installed.version}. Make that directory writable, then run \`cotal update\`.`;
        }
        materializeCodexPlugin(programs, version);
        const marketplace = configuredMarketplace(codex);
        const desired = codexMarketplaceDir();
        const needsRegistration = marketplaceRegistrationStale(marketplace);
        let deferred: string | undefined;
        if (needsRefresh) refreshCache(cache, version);
        if (needsRegistration) {
          const config = join(codexHome(), "config.toml");
          // The config path is only checked when the existing registration really needs an edit.
          if (isConfigProtected(config)) {
            deferred = protectedRegistration(config);
          } else {
            if (marketplace) {
              const removed = codex("plugin", "marketplace", "remove", MARKETPLACE);
              if (removed.status !== 0) throw new Error(`codex plugin marketplace remove failed:\n${removed.output}`);
            }
            const added = codex("plugin", "marketplace", "add", desired);
            if (added.status !== 0) throw new Error(`codex plugin marketplace add failed:\n${added.output}`);
            const registered = configuredMarketplace(codex);
            if (!registered || realpathSync(registered) !== realpathSync(desired))
              throw new Error(`Codex did not register marketplace ${MARKETPLACE} at ${desired}`);
          }
        }
        if (needsRefresh || needsRegistration) {
          const current = installedPlugin(codex(...COTAL_PLUGIN_LIST));
          if (current?.version !== version || current.disabled !== installed.disabled)
            throw new Error(`Codex did not retain ${PLUGIN}@${MARKETPLACE} ${version} with its previous enablement`);
        }
        const current = `${PLUGIN}@${MARKETPLACE} ${version}; ${installed.disabled ? "remains disabled" : "new Codex conversations load it"}`;
        return deferred ? `${current}. ${deferred}` : current;
      });
    },
  },
  status: (input) => [{ ...statusRow(input), action: "connector" }],
  /** Codex keeps each copy in a folder that is named after the plugin's version, which starts with the release. */
  refreshOwed: ({ version }) => {
    try {
      const copies = readdirSync(pluginCache());
      return copies.length > 0 && !copies.some(copy => copy.startsWith(`${version}+`) && existsSync(join(pluginCache(), copy, ".codex-plugin", "plugin.json")));
    } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : undefined; }
  },
};

registry.register(codexSetupProvider);
