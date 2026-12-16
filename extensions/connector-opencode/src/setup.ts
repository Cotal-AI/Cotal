/**
 * `cotal setup` for OpenCode chats the person opens: copy the plugin bundle into a folder Cotal owns
 * under the Cotal home, beside the record of the CLI that serves its identities, and tell the person
 * the one entry their own OpenCode config needs. The person's config is theirs: setup never writes it.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { registry, type ConnectorSetupInput, type ConnectorSetupProvider, type ConnectorStatusInput, type ConnectorStatusRow } from "@cotal-ai/core";

const BUNDLE = fileURLToPath(new URL("./plugin", import.meta.url));
const DOCS_URL = "https://github.com/Cotal-AI/Cotal/blob/main/docs/connect-opencode.mdx";
/** Beside the plugin's entry: the argv that runs the CLI, as `personal2.ts` reads it. */
const CLI_RECORD = "cli.json";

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

/** What the folder holds from this package's build. */
const ASSETS = ["index.js", "docs-index.bin", "docs-bundle.bin"] as const;

/** Write `bytes` to `path` only when they differ, through a sibling temp file renamed over it. */
function writeIfChanged(path: string, bytes: Buffer): boolean {
  if (existsSync(path) && readFileSync(path).equals(bytes)) return false;
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, bytes);
  renameSync(temp, path);
  return true;
}

/**
 * Bring the folder to this release in place, file by file, writing only what changed. OpenCode
 * watches a configured local plugin folder (`config/plugin/source.ts` in its core) and reloads the
 * plugin when a file its entry imports changes, so the folder is never swapped and an unchanged
 * file is never rewritten. `cli.json` and `release` are not imported, so writing them reloads nothing.
 * Returns the files that changed.
 */
function materialize(cotal: readonly string[], wrote?: ConnectorSetupInput["wrote"]): string[] {
  for (const asset of ASSETS)
    if (!existsSync(join(BUNDLE, asset))) throw new Error(`plugin bundle missing: ${join(BUNDLE, asset)}; build the OpenCode connector`);
  const dest = personalPluginDir();
  mkdirSync(dest, { recursive: true });
  const files: Array<[string, Buffer]> = [
    ...ASSETS.map((asset): [string, Buffer] => [asset, readFileSync(join(BUNDLE, asset))]),
    [CLI_RECORD, Buffer.from(`${JSON.stringify({ argv: cotal })}\n`)],
    ["release", Buffer.from(`${release()}\n`)],
  ];
  const changed = files.filter(([name, bytes]) => writeIfChanged(join(dest, name), bytes)).map(([name]) => name);
  for (const name of changed) wrote?.("OpenCode plugin file", join(dest, name));
  return changed;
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

function installed(): string | undefined {
  try { return readFileSync(join(personalPluginDir(), "release"), "utf8").trim(); } catch { return undefined; }
}

function statusRow({ version }: ConnectorStatusInput): ConnectorStatusRow {
  const row = (state: ConnectorStatusRow["state"], text: string): ConnectorStatusRow => ({ label: "OpenCode plugin", state, text });
  const at = installed();
  if (at === undefined) return row("off", "not installed · run `cotal setup` in a terminal to connect OpenCode chats you open yourself");
  if (at !== version) return row("warn", "stale · run `cotal update`");
  const entry = configHasEntry();
  if (entry === undefined) return row("warn", `plugin directory ready; ${openCodeConfigFile()} could not be read`);
  return entry ? row("ok", "current") : row("warn", `plugin directory ready; config entry not found · add ${configEntry()} to "plugins" in ${openCodeConfigFile()}`);
}

/** What the person does to turn the plugin on. Setup never writes their config. */
function applyText(dir: string): string {
  const file = openCodeConfigFile();
  const already = configHasEntry() === true;
  return `${release()} at ${dir}. ` + (already
    ? `${file} already names it, so a running OpenCode loads any change to the plugin itself.`
    : `Setup did not edit your OpenCode config. To turn it on, add this entry to the "plugins" list in ${file}: ${configEntry(dir)}. ` +
      "OpenCode loads it when it reads that change; if it does not, run `opencode service restart`.");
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
    run({ cotal, wrote }: ConnectorSetupInput) {
      materialize(cotal, wrote);
      return applyText(personalPluginDir());
    },
  },
  refresh: {
    name: "opencode-plugin-refresh",
    title: "Refresh the OpenCode plugin",
    explain: "Rewrites the Cotal plugin folder that OpenCode chats load for this release.",
    context: [DOCS_URL],
    run({ cotal }: ConnectorSetupInput) {
      if (installed() === undefined) return "not installed";
      const changed = materialize(cotal);
      if (!changed.includes("index.js")) return `${release()} at ${personalPluginDir()}; the plugin itself is unchanged, so OpenCode reloads nothing`;
      return `${release()} at ${personalPluginDir()}. A running OpenCode reloads the changed plugin now: chats connected to Cotal are disconnected and connect again with cotal_connect`;
    },
  },
  status: (input) => [statusRow(input)],
  refreshOwed: ({ version }) => {
    const at = installed();
    return at === undefined ? false : at !== version;
  },
};

registry.register(opencodeSetupProvider);
