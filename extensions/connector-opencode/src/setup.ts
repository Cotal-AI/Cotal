/**
 * `cotal setup` for OpenCode chats the person opens: copy the plugin bundle into a folder Cotal owns
 * under the Cotal home, beside the record of the CLI that serves its identities, and tell the person
 * the one entry their own OpenCode config needs. The person's config is theirs: setup never writes it.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

/** Write the bundle, the CLI record and the release, replacing an earlier copy whole. */
function materialize(cotal: readonly string[], wrote?: ConnectorSetupInput["wrote"]): string {
  if (!existsSync(join(BUNDLE, "index.js"))) throw new Error(`plugin bundle missing: ${BUNDLE}; build the OpenCode connector`);
  const dest = personalPluginDir();
  const staging = `${dest}.staging.${process.pid}`;
  const old = `${dest}.old.${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  cpSync(BUNDLE, staging, { recursive: true });
  writeFileSync(join(staging, CLI_RECORD), `${JSON.stringify({ argv: cotal })}\n`);
  writeFileSync(join(staging, "release"), `${release()}\n`);
  if (existsSync(dest)) renameSync(dest, old);
  renameSync(staging, dest);
  rmSync(old, { recursive: true, force: true });
  wrote?.("OpenCode plugin folder", dest);
  return dest;
}

function installed(): string | undefined {
  try { return readFileSync(join(personalPluginDir(), "release"), "utf8").trim(); } catch { return undefined; }
}

function statusRow({ version }: ConnectorStatusInput): ConnectorStatusRow {
  const row = (state: ConnectorStatusRow["state"], text: string): ConnectorStatusRow => ({ label: "OpenCode plugin", state, text });
  const at = installed();
  if (at === undefined) return row("off", "not installed · run `cotal setup` in a terminal to connect OpenCode chats you open yourself");
  return at === version ? row("ok", "current") : row("warn", "stale · run `cotal update`");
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
      const dir = materialize(cotal, wrote);
      return `${release()} at ${dir}. To turn it on, add ${configEntry(dir)} to "plugins" in ~/.config/opencode/opencode.json, then restart OpenCode with \`opencode service restart\``;
    },
  },
  refresh: {
    name: "opencode-plugin-refresh",
    title: "Refresh the OpenCode plugin",
    explain: "Rewrites the Cotal plugin folder that OpenCode chats load for this release.",
    context: [DOCS_URL],
    run({ cotal }: ConnectorSetupInput) {
      if (installed() === undefined) return "not installed";
      const dir = materialize(cotal);
      return `${release()} at ${dir}; restart OpenCode with \`opencode service restart\` to load it`;
    },
  },
  status: (input) => [statusRow(input)],
  refreshOwed: ({ version }) => {
    const at = installed();
    return at === undefined ? false : at !== version;
  },
};

registry.register(opencodeSetupProvider);
