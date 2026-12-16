/**
 * `cotal setup` for OpenCode chats the person opens: write the plugin into a folder Cotal owns under
 * the Cotal home, beside the record of the CLI that serves its identities, and tell the person the
 * one entry their own OpenCode config needs. The person's config is theirs: setup never writes it.
 *
 * The folder holds a small fixed entry (`index.js`, see personal-loader.ts), the plugin in
 * `current/`, and, after an update a running OpenCode still holds, the next plugin in `next/`.
 * OpenCode v2 watches a configured plugin folder and reloads the plugin when a file its entry
 * imports changes, so nothing it may have loaded is ever rewritten: an update stages `next/`, and
 * the entry promotes it when OpenCode next starts.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { registry, type ConnectorSetupInput, type ConnectorSetupProvider, type ConnectorStatusInput, type ConnectorStatusRow } from "@cotal-ai/core";

const PLUGIN = fileURLToPath(new URL("./plugin", import.meta.url));
const ENTRY = fileURLToPath(new URL("./personal/index.js", import.meta.url));
const DOCS_URL = "https://github.com/Cotal-AI/Cotal/blob/main/docs/connect-opencode.mdx";
/** Beside the plugin: the argv that runs the CLI, as `personal2.ts` reads it. */
const CLI_RECORD = "cli.json";
/** What the plugin folder holds from this package's build. */
const ASSETS = ["index.js", "docs-index.bin", "docs-bundle.bin"] as const;
export const RESTART_WARNING = "Restarting OpenCode restarts every OpenCode chat you have open, so finish or pause them first.";

function cotalHome(): string {
  if (process.env.COTAL_HOME) return process.env.COTAL_HOME;
  if (process.platform === "win32" && process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, "Cotal");
  return join(homedir(), ".cotal");
}

/** The folder the person's OpenCode config names. */
export function personalPluginDir(): string {
  return join(cotalHome(), "opencode-plugin");
}

/** The entry the person adds to `plugins` in their own OpenCode config. */
export function configEntry(dir = personalPluginDir()): string {
  return JSON.stringify({ package: dir, options: { personal: true } });
}

function release(): string {
  return (JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as { version: string }).version;
}

/** A plugin folder's files: the build's plugin, renamed so only the entry is `index.js`, the CLI
 *  record and the release. */
function pluginFiles(cotal: readonly string[]): Array<[string, Buffer]> {
  for (const asset of ASSETS)
    if (!existsSync(join(PLUGIN, asset))) throw new Error(`plugin bundle missing: ${join(PLUGIN, asset)}; build the OpenCode connector`);
  return [
    ...ASSETS.map((asset): [string, Buffer] => [asset === "index.js" ? "plugin.js" : asset, readFileSync(join(PLUGIN, asset))]),
    [CLI_RECORD, Buffer.from(`${JSON.stringify({ argv: cotal })}\n`)],
    ["release", Buffer.from(`${release()}\n`)],
  ];
}

/** Write `files` into a fresh `name` folder under `dir`, staged beside it and renamed into place. */
function writeFolder(dir: string, name: string, files: ReadonlyArray<[string, Buffer]>): string {
  const dest = join(dir, name);
  const staging = `${dest}.staging.${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  for (const [file, bytes] of files) writeFileSync(join(staging, file), bytes);
  rmSync(dest, { recursive: true, force: true });
  renameSync(staging, dest);
  return dest;
}

const same = (path: string, bytes: Buffer): boolean => existsSync(path) && readFileSync(path).equals(bytes);

/**
 * Whether an OpenCode server may hold the plugin now. The entry writes `loaded.json` with its
 * server's pid when it loads the plugin (personal-loader.ts). A live pid is loaded; so is a file
 * that cannot be read, or a pid whose liveness cannot be checked. Only a missing file or a pid that
 * is gone reads as not loaded. A reused pid reads as loaded, which only delays an update to the
 * next start.
 */
export function pluginLoaded(dir = personalPluginDir(), alive: (pid: number) => boolean | undefined = pidAlive): boolean {
  let lease: unknown;
  try { lease = JSON.parse(readFileSync(join(dir, "loaded.json"), "utf8")); }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
  const pid = (lease as { pid?: unknown } | null)?.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return true;
  return alive(pid) !== false;
}

function pidAlive(pid: number): boolean | undefined {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? false : undefined; }
}

type Placed = { state: "current" | "written" | "staged"; changed: boolean };

/**
 * Put this release where OpenCode will run it. With no server holding the plugin, `current/` and
 * the entry are written now. With one, nothing it may have loaded is touched: the plugin goes to
 * `next/` and the entry promotes it on the server's next start. The entry itself is written only
 * when no server holds it.
 */
function place(cotal: readonly string[], wrote?: ConnectorSetupInput["wrote"], loaded = pluginLoaded()): Placed {
  const dir = personalPluginDir();
  mkdirSync(dir, { recursive: true });
  const files = pluginFiles(cotal);
  const entry = readFileSync(ENTRY);
  const upToDate = files.every(([file, bytes]) => same(join(dir, "current", file), bytes)) && same(join(dir, "index.js"), entry);
  if (upToDate) {
    rmSync(join(dir, "next"), { recursive: true, force: true });
    return { state: "current", changed: false };
  }
  if (loaded) {
    if (files.every(([file, bytes]) => same(join(dir, "next", file), bytes))) return { state: "staged", changed: false };
    const staged = writeFolder(dir, "next", files);
    wrote?.("OpenCode plugin update", staged);
    return { state: "staged", changed: true };
  }
  rmSync(join(dir, "next"), { recursive: true, force: true });
  const current = writeFolder(dir, "current", files);
  wrote?.("OpenCode plugin", current);
  if (!same(join(dir, "index.js"), entry)) {
    writeFileSync(join(dir, "index.js.tmp"), entry);
    renameSync(join(dir, "index.js.tmp"), join(dir, "index.js"));
    wrote?.("OpenCode plugin entry", join(dir, "index.js"));
  }
  return { state: "written", changed: true };
}

/** The person's global OpenCode config: `opencode.jsonc` or `opencode.json`, whichever exists,
 *  under the OpenCode config folder. `opencode.json` when neither does. */
export function openCodeConfigFile(): string {
  const dir = join(process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"), "opencode");
  for (const name of ["opencode.jsonc", "opencode.json"]) if (existsSync(join(dir, name))) return join(dir, name);
  return join(dir, "opencode.json");
}

/** Whether the person's config names this folder with the personal option on. Read only, and a text
 *  match, because the file is JSONC the person owns. */
export function entryPresent(text: string, dir = personalPluginDir()): boolean {
  return text.includes(JSON.stringify(dir)) && /"personal"\s*:\s*true/.test(text);
}

function configHasEntry(): boolean | undefined {
  try { return entryPresent(readFileSync(openCodeConfigFile(), "utf8")); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : undefined; }
}

const readRelease = (path: string): string | undefined => { try { return readFileSync(path, "utf8").trim(); } catch { return undefined; } };
const UPDATE_READY = `update ready: restart OpenCode to use it (\`opencode service restart\`). ${RESTART_WARNING}`;

function statusRow({ version }: ConnectorStatusInput): ConnectorStatusRow {
  const row = (state: ConnectorStatusRow["state"], text: string): ConnectorStatusRow => ({ label: "OpenCode plugin", state, text });
  const dir = personalPluginDir();
  const running = readRelease(join(dir, "current", "release"));
  if (running === undefined) return row("off", "not installed · run `cotal setup` in a terminal to connect OpenCode chats you open yourself");
  if (readRelease(join(dir, "next", "release")) === version) return row("warn", UPDATE_READY);
  if (running !== version) return row("warn", "stale · run `cotal update`");
  const entry = configHasEntry();
  if (entry === undefined) return row("warn", `plugin directory ready; ${openCodeConfigFile()} could not be read`);
  return entry ? row("ok", "current") : row("warn", `plugin directory ready; config entry not found · add ${configEntry()} to "plugins" in ${openCodeConfigFile()}`);
}

/** What the person does to turn the plugin on. Setup never writes their config. */
function applyText(placed: Placed): string {
  const dir = personalPluginDir();
  const file = openCodeConfigFile();
  if (placed.state === "staged") return `${release()} staged in ${join(dir, "next")}; ${UPDATE_READY}`;
  if (configHasEntry() === true) return `${release()} at ${dir}. ${file} already names it.`;
  return `${release()} at ${dir}. Setup did not edit your OpenCode config. To turn it on, add this entry to the "plugins" list in ${file}: ${configEntry(dir)}. ` +
    `OpenCode loads it when it reads that change. If it does not, run \`opencode service restart\`. ${RESTART_WARNING}`;
}

export const opencodeSetupProvider: ConnectorSetupProvider = {
  kind: "connector-setup",
  name: "opencode",
  requires: ["opencode"],
  connector: {
    name: "opencode-plugin",
    title: "Install the OpenCode plugin",
    explain: "Installs Cotal for OpenCode chats you open yourself: a chat asks to connect with cotal_connect, and you approve its permissions in Cotal. " +
      "Setup does not edit your OpenCode config; it prints the one plugins entry to add.",
    context: [DOCS_URL],
    run: ({ cotal, wrote }: ConnectorSetupInput) => applyText(place(cotal, wrote)),
  },
  refresh: {
    name: "opencode-plugin-refresh",
    title: "Refresh the OpenCode plugin",
    explain: "Brings the Cotal plugin for OpenCode chats to this release. While OpenCode runs it, the update waits for OpenCode's next start.",
    context: [DOCS_URL],
    run({ cotal }: ConnectorSetupInput) {
      if (readRelease(join(personalPluginDir(), "current", "release")) === undefined) return "not installed";
      const placed = place(cotal);
      return placed.state === "current" ? `${release()} at ${personalPluginDir()}; already current` : applyText(placed);
    },
  },
  status: (input) => [statusRow(input)],
  refreshOwed: ({ version }) => {
    const dir = personalPluginDir();
    const running = readRelease(join(dir, "current", "release"));
    if (running === undefined) return false;
    return running !== version && readRelease(join(dir, "next", "release")) !== version;
  },
};

registry.register(opencodeSetupProvider);
