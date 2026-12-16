import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { registry, type ConnectorSetupProvider } from "@cotal-ai/core";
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

const provider: ConnectorSetupProvider = {
  kind: "connector-setup", name: "hermes",
  connector: {
    name: "hermes-connected", title: "Connect Hermes chats", explain: "Installs an opt-in plugin for chats you open in Hermes.",
    run({ cotal, wrote, machineHost }) {
      if (machineHost || process.platform === "win32") return "Connected Hermes setup requires a person's local Unix gateway";
      const home = hermesSourceHome();
      const config = join(home, "config.yaml");
      regular(config);
      const readConfig = () => existsSync(config) ? readFileSync(config, "utf8") : "";
      const before = readConfig();
      const after = enableConnectedPlugin(before);
      const dir = join(home, "plugins", NAME);
      const release = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;
      const record = JSON.stringify({ argv: cotal, release });
      if (existsSync(dir)) {
        if (lstatSync(dir).isSymbolicLink() || !existsSync(join(dir, "setup.json")) || readFileSync(join(dir, "setup.json"), "utf8") !== record)
          throw new Error("The installed Cotal plugin for Hermes differs from this release. Stop Hermes, remove only the cotal-connected plugin folder, and run Cotal setup again.");
      } else {
        const plugins = join(home, "plugins");
        mkdirSync(plugins, { recursive: true, mode: 0o700 });
        const staging = join(plugins, `.cotal-connected-${randomUUID()}`);
        mkdirSync(staging, { mode: 0o700 });
        try {
          copyFileSync(join(ROOT, "plugin", "cotal", "connected_plugin.py"), join(staging, "__init__.py"));
          copyFileSync(join(ROOT, "dist", "connected.mjs"), join(staging, "connected.mjs"));
          put(join(staging, "plugin.yaml"), `name: ${NAME}\nkind: standalone\nversion: ${release}\n`);
          put(join(staging, "setup.json"), record);
          renameSync(staging, dir);
        } finally {
          if (existsSync(staging)) {
            for (const asset of ["__init__.py", "connected.mjs", "plugin.yaml", "setup.json"]) {
              const file = join(staging, asset);
              if (existsSync(file)) unlinkSync(file);
            }
            rmdirSync(staging);
          }
        }
      }
      if (before !== after) {
        writeConnectedOptIn(config, before);
        wrote?.("Enabled the connected Hermes plugin", config);
      }
      return "Restart Hermes when ready, reopen your chat, and ask it to connect with cotal_connect.";
    },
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

registry.register(provider);
