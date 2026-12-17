import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { acquireLock, registry, type ConnectorSetupInput, type ConnectorSetupProvider } from "@cotal-ai/core";
import { hermesSourceHome } from "./saved-sessions.js";

const NAME = "cotal-connected";
const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** Insert only the opt-in; untouched config and comments retain their exact bytes. */
export function enableConnectedPlugin(text: string): string {
  const parsed = parseDocument(text);
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const append = (value: string) => text + (text && !text.endsWith("\n") ? newline : "") + value + newline;
  const refuse = () => new Error("Cotal setup cannot safely edit plugins.enabled; add cotal-connected to that list and run setup again");
  if (parsed.errors.length || (parsed.contents !== null && (!isMap(parsed.contents) || parsed.contents.flow))) throw refuse();
  const plugin = parsed.get("plugins", true);
  if (plugin === undefined) {
    if (/^\.{3}(?:[ \t]|$)/m.test(text)) throw refuse();
    return append(`plugins:${newline}  enabled: [${NAME}]`);
  }
  if (!isMap(plugin)) throw refuse();
  const enabled = plugin.get("enabled", true);
  if (enabled === undefined) {
    if (!plugin.range) throw refuse();
    if (plugin.flow) {
      const at = plugin.range[1] - 1;
      if (text[at] !== "}") throw refuse();
      const prefix = plugin.items.length && !text.slice(plugin.range[0], at).trimEnd().endsWith(",") ? ", " : "";
      return text.slice(0, at) + `${prefix}enabled: [${NAME}]` + text.slice(at);
    }
    const start = text.lastIndexOf("\n", plugin.range[0] - 1) + 1;
    const indent = /^ +/.exec(text.slice(start))?.[0];
    if (!indent) throw refuse();
    return text.slice(0, start) + `${indent}enabled: [${NAME}]${newline}` + text.slice(start);
  }
  if (!isSeq(enabled) || !enabled.range || enabled.items.some((item) => !isScalar(item) || typeof item.value !== "string")) throw refuse();
  if (enabled.items.some((item) => isScalar(item) && item.value === NAME)) return text;
  if (enabled.flow) {
    const at = enabled.range[1] - 1;
    if (text[at] !== "]") throw refuse();
    const prefix = enabled.items.length && !text.slice(enabled.range[0], at).trimEnd().endsWith(",") ? ", " : "";
    return text.slice(0, at) + prefix + NAME + text.slice(at);
  }
  const start = text.lastIndexOf("\n", enabled.range[0] - 1) + 1;
  const indent = /^ +(?=- )/.exec(text.slice(start))?.[0];
  if (!indent) throw refuse();
  return text.slice(0, start) + `${indent}- ${NAME}${newline}` + text.slice(start);
}

function regular(path: string): void {
  if (existsSync(path) && !lstatSync(path).isFile()) throw new Error("Cotal setup requires regular Hermes config and plugin files");
}

function put(path: string, value: string): void {
  regular(path);
  const scratch = `${path}.${randomUUID()}.tmp`;
  const mode = existsSync(path) ? lstatSync(path).mode & 0o777 : 0o600;
  writeFileSync(scratch, value, { flag: "wx", mode });
  try { renameSync(scratch, path); } catch (error) { unlinkSync(scratch); throw error; }
}

const manifest = (release: string) => `name: ${NAME}\nkind: standalone\nversion: ${release}\n`;
const digest = (data: string) => createHash("sha256").update(data).digest("hex");
const pluginDir = () => join(hermesSourceHome(), "plugins", NAME);

function installed(dir: string) {
  const folder = lstatSync(dir, { throwIfNoEntry: false });
  if (!folder) return;
  if (!folder.isDirectory()) throw new Error("Expected a regular Hermes plugin directory");
  const record = join(dir, "setup.json");
  regular(record);
  const saved = JSON.parse(readFileSync(record, "utf8"));
  if (!Array.isArray(saved?.argv) || saved.argv.length < 2 || !saved.argv.every((a: unknown) => typeof a === "string" && a) || typeof saved.release !== "string")
    throw new Error("Unrecognized Hermes plugin setup record");
  for (const name of ["__init__.py", "connected.mjs", "plugin.yaml"]) {
    const path = join(dir, name);
    regular(path);
    const bytes = readFileSync(path, "utf8");
    if ((saved.files && saved.files[name] !== digest(bytes)) || (name === "plugin.yaml" && bytes !== manifest(saved.release)))
      throw new Error(`Cotal cannot replace the modified Hermes plugin file ${path}`);
  }
  return saved as { release: string; argv: string[]; files?: Record<string, string> };
}

function place({ cotal, wrote, machineHost }: ConnectorSetupInput, refresh: boolean): string {
  if (machineHost || process.platform === "win32") return "Connected Hermes setup requires a person's local Unix gateway";
  const home = hermesSourceHome();
  const dir = pluginDir();
  if (refresh && !existsSync(join(dir, "setup.json"))) return "not installed";
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = acquireLock(join(home, ".cotal-connected.lock"));
  try {
    const previous = installed(dir);
    if (refresh && !previous) return "not installed";
    const config = join(home, "config.yaml");
    regular(config);
    const before = existsSync(config) ? readFileSync(config, "utf8") : "";
    const enable = !refresh && enableConnectedPlugin(before) !== before;
    const release = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version as string;
    const assets: Record<string, string> = {
      "__init__.py": readFileSync(join(ROOT, "plugin", "cotal", "connected_plugin.py"), "utf8"),
      "connected.mjs": readFileSync(join(ROOT, "dist", "connected.mjs"), "utf8"),
      "plugin.yaml": manifest(release),
    };
    const files = Object.fromEntries(Object.entries(assets).map(([name, text]) => [name, digest(text)]));
    const record = JSON.stringify({ argv: cotal, release, files });
    if (!previous || readFileSync(join(dir, "setup.json"), "utf8") !== record) {
      mkdirSync(join(home, "plugins"), { recursive: true, mode: 0o700 });
      const staging = mkdtempSync(join(home, ".cotal-connected-"));
      try {
        for (const [name, text] of Object.entries(assets)) put(join(staging, name), text);
        put(join(staging, "setup.json"), record);
        if (!previous) renameSync(staging, dir);
        else {
          // Older releases kept no hashes. Preserve their original files before the first upgrade.
          if (!previous.files) {
            const backup = mkdtempSync(join(home, ".cotal-connected-backup-"));
            for (const name of [...Object.keys(assets), "setup.json"]) put(join(backup, name), readFileSync(join(dir, name), "utf8"));
            wrote?.("Previous Hermes plugin", backup);
          }
          for (const name of [...Object.keys(assets), "setup.json"]) renameSync(join(staging, name), join(dir, name));
        }
      } finally { rmSync(staging, { recursive: true, force: true }); }
      wrote?.("Connected Hermes plugin", dir);
    }
    if (enable) {
      writeConnectedOptIn(config, before);
      wrote?.("Enabled the connected Hermes plugin", config);
    }
    return "Restart Hermes when ready, reopen your chat, and ask it to connect to Cotal.";
  } finally { lock.release(); }
}

export const hermesSetupProvider: ConnectorSetupProvider = {
  kind: "connector-setup", name: "hermes",
  available: () => process.platform !== "win32",
  connector: {
    name: "hermes-connected", title: "Connect Hermes chats", explain: "Installs an opt-in plugin for chats you open in Hermes Gateway 0.19.0. Restart the gateway after setup.",
    run: input => place(input, false),
  },
  refresh: {
    name: "hermes-connected-refresh", title: "Refresh the Hermes plugin", explain: "Update an installed Hermes plugin without enabling it.",
    run: input => place(input, true),
  },
  refreshOwed({ version }) {
    try {
      const saved = installed(pluginDir());
      return !!saved && saved.release !== version;
    } catch { return undefined; }
  },
  status({ version }) {
    const label = "Hermes plugin";
    try {
      const saved = installed(pluginDir());
      if (!saved) return [{ label, action: "connector", state: "off", text: "not installed" }];
      if (saved.release !== version) return [{ label, action: "connector", state: "warn", text: "stale · run `cotal update`" }];
      const config = readFileSync(join(hermesSourceHome(), "config.yaml"), "utf8");
      if (enableConnectedPlugin(config) !== config) return [{ label, action: "connector", state: "off", text: "not enabled" }];
      return [{ label, action: "connector", state: "ok", text: "installed and enabled" }];
    } catch { return [{ label, action: "connector", state: "warn", text: "check the Hermes plugin and run `cotal setup`" }]; }
  },
};

/** Apply the same opt-in during setup and its file-preservation check. */
export function writeConnectedOptIn(config: string, before: string): void {
  regular(config);
  const current = existsSync(config) ? readFileSync(config, "utf8") : "";
  if (current !== before) throw new Error("Hermes configuration changed during Cotal setup; run setup again");
  const after = enableConnectedPlugin(before);
  if (after !== before) put(config, after);
}

registry.register(hermesSetupProvider);
