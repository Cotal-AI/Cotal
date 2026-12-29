import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireLock, registry, type ConnectorSetupInput, type ConnectorSetupProvider } from "@cotal-ai/core";
import { hasStandaloneSignature } from "./spawn-discovery.js";

const dist = fileURLToPath(new URL("./", import.meta.url));
// Pi loads `index.js`, which has Node load the program.
const program = "cotal.mjs";
const assets = ["index.js", "cli.json", "release", "docs-index.bin", "docs-bundle.bin", program];
const receipt = "cotal-setup.json";
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function agentDir(): string {
  const dir = process.env.PI_CODING_AGENT_DIR;
  if (!dir) return join(homedir(), ".pi", "agent");
  if (dir === "~" || dir.startsWith("~/")) return join(homedir(), dir.slice(2));
  if (!isAbsolute(dir)) throw new Error("Pi setup needs an absolute Pi agent directory");
  return dir;
}

/** Never adopt a manual installation or replace a file the person edited. Missing assets are repairable. */
function installed(dir: string): "absent" | "incomplete" | "intact" {
  const folder = stat(dir);
  if (!folder) return "absent";
  const refuse = () => new Error(`Pi setup found unrecognized or modified files in ${dir}. Move them outside Pi's extensions folder before running setup again.`);
  if (!folder.isDirectory() || !stat(join(dir, receipt))?.isFile()) throw refuse();
  const hashes = JSON.parse(readFileSync(join(dir, receipt), "utf8"));
  // Up to 0.247.0 `index.js` was the whole program, so such a record doesn't name the other file.
  const named = assets.filter(name => typeof hashes?.[name] === "string");
  if (!assets.every(name => name === program || named.includes(name))) throw refuse();
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === receipt) continue;
    if (!entry.isFile() || !named.includes(entry.name) || digest(readFileSync(join(dir, entry.name))) !== hashes[entry.name]) throw refuse();
  }
  return entries.length === named.length + 1 ? "intact" : "incomplete";
}

function place({ cotal, machineHost, wrote }: ConnectorSetupInput, refresh: boolean): string {
  if (machineHost) return "Personal Pi setup is for local chats only";
  const agent = agentDir();
  const extensions = join(agent, "extensions");
  const dir = join(extensions, "cotal");
  if (refresh && !stat(join(dir, receipt))) return "not installed by Cotal";
  if (!process.getuid) throw new Error("Personal Pi chats require a platform that can verify file ownership");
  if (cotal.length < 2 || !cotal.every(arg => typeof arg === "string" && arg.length) || !isAbsolute(cotal[0]!) || !isAbsolute(cotal.at(-1)!))
    throw new Error("Pi setup requires an absolute Cotal CLI command");
  mkdirSync(extensions, { recursive: true, mode: 0o700 });
  if (!stat(extensions)?.isDirectory()) throw new Error("Pi setup requires a regular extensions directory");
  const lock = acquireLock(join(agent, ".cotal-setup.lock"));
  try {
    const state = installed(dir);
    if (refresh && state === "absent") return "not installed";
    for (const item of readdirSync(extensions, { withFileTypes: true })) {
      if (item.name === "cotal" || (!item.isDirectory() && !/\.[jt]s$/.test(item.name))) continue;
      const file = join(extensions, item.name);
      const entry = item.isDirectory() ? join(file, "index.js") : file;
      if (stat(entry)?.isFile() && hasStandaloneSignature(entry))
        throw new Error(`Move the standalone Cotal copy at ${entry} outside Pi's extensions folder before running setup again.`);
    }
    const { version } = JSON.parse(readFileSync(join(dist, "../package.json"), "utf8"));
    const files = new Map<string, Buffer>([
      ["index.js", readFileSync(join(dist, "personal-entry.js"))],
      [program, readFileSync(join(dist, "standalone.js"))],
      ["cli.json", Buffer.from(`${JSON.stringify({ argv: cotal })}\n`)],
      ["release", Buffer.from(`${version}\n`)],
      ["docs-index.bin", readFileSync(join(dist, "docs-index.bin"))],
      ["docs-bundle.bin", readFileSync(join(dist, "docs-bundle.bin"))],
    ]);
    const record = JSON.stringify(Object.fromEntries([...files].map(([name, data]) => [name, digest(data)])));
    if (state === "intact" && readFileSync(join(dir, receipt), "utf8") === record) return `Pi extension ${version} already current`;
    // Stage outside discovery so Pi can never load the replacement as a second extension.
    const staging = mkdtempSync(join(agent, ".cotal-pi-"));
    const next = join(staging, "next");
    const old = join(staging, "old");
    try {
      mkdirSync(next, { mode: 0o700 });
      for (const [name, bytes] of files) writeFileSync(join(next, name), bytes, { mode: 0o600 });
      writeFileSync(join(next, receipt), record, { mode: 0o600 });
      if (state !== "absent") renameSync(dir, old);
      try { renameSync(next, dir); }
      catch (error) {
        if (state !== "absent") renameSync(old, dir);
        throw error;
      }
    } finally {
      if (!stat(old) || !stat(next)) rmSync(staging, { recursive: true, force: true });
    }
    wrote?.("Pi extension", dir);
    return `Pi extension ${version} installed. Reopen your Pi chat and ask it to connect to Cotal.`;
  } finally { lock.release(); }
}

export const piSetupProvider: ConnectorSetupProvider = {
  kind: "connector-setup", name: "pi", requires: ["pi"],
  ...(process.getuid ? {} : { available: () => false }),
  connector: {
    name: "pi-extension", title: "Connect Pi chats", explain: "Install the Cotal extension for chats you open in Pi.",
    run: input => place(input, false),
  },
  refresh: {
    name: "pi-extension-refresh", title: "Refresh the Pi extension", explain: "Update the Pi extension installed by Cotal setup.",
    run: input => place(input, true),
  },
  refreshOwed({ version }) {
    try {
      const dir = join(agentDir(), "extensions", "cotal");
      if (!stat(join(dir, receipt))) return false;
      return installed(dir) !== "intact" || readFileSync(join(dir, "release"), "utf8").trim() !== version;
    } catch { return undefined; }
  },
  status(input) {
    const label = "Pi extension";
    try {
      if (!stat(join(agentDir(), "extensions", "cotal", receipt))) return [{ label, action: "connector", state: "off", text: "not installed by Cotal" }];
      if (piSetupProvider.refreshOwed!(input) === false) return [{ label, action: "connector", state: "ok", text: "current" }];
    } catch { /* Report unreadable files below. */ }
    return [{ label, action: "connector", state: "warn", text: "stale or modified · check your Pi extension and run `cotal setup`" }];
  },
};
registry.register(piSetupProvider);
