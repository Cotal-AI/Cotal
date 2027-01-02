/** Whether the Claude plugin refresh is owed, read from Claude's own records and the installed bytes, with no process,
 *  no write and no lock: true for a stale or missing install, false for current or nothing installed, undefined when it
 *  cannot tell. Undefined never starts a refresh, so an unreadable install is never rewritten blind. */
import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";

const suite = createSuite();
const root = mkdtempSync(join(tmpdir(), "cotal-claude-refresh-owed-"));
const keys = ["HOME", "USERPROFILE", "COTAL_HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_PLUGIN_CACHE_DIR", "XDG_CONFIG_HOME", "APPDATA", "PATH"] as const;
const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
const bin = join(root, "bin");
mkdirSync(bin);
process.env.PATH = bin;
const { claudeSetupProvider } = await import("../src/setup.js");
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;
const input = { version, skillsRemedy: "run `cotal update`" };
const cotal = [process.execPath, join(root, "cotal.js")];

type Read = (input: { version: string; skillsRemedy: string }) => boolean | undefined;
const owed = (): boolean | undefined => {
  const read = (claudeSetupProvider as { refreshOwed?: Read }).refreshOwed;
  assert.equal(typeof read, "function", "the provider offers refreshOwed");
  return read!(input);
};

/** A home where the real setup installed the plugin at user scope through a stand-in Claude that keeps its own records. */
function installed(name: string): { home: string; market: string; plugin: string; records: string; claude: string; restoreClaude: () => void } {
  const home = join(root, name);
  mkdirSync(home);
  Object.assign(process.env, { HOME: home, USERPROFILE: home, COTAL_HOME: join(home, "cotal"), XDG_CONFIG_HOME: join(home, "config"), APPDATA: join(home, "appdata") });
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR;
  const plugins = join(home, ".claude", "plugins");
  const records = join(plugins, "installed_plugins.json");
  const market = join(home, "cotal", "claude-plugin");
  const plugin = join(market, "cotal");
  mkdirSync(plugins, { recursive: true });
  writeFileSync(join(home, ".claude.json"), "{}");
  const claude = join(bin, "claude");
  const script = `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const records = ${JSON.stringify(records)};
const manifest = ${JSON.stringify(join(plugin, ".claude-plugin", "plugin.json"))};
const current = () => existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).version : "0.0.0";
const folder = existsSync(${JSON.stringify(join(home, "loads-from-folder"))}) ? { readFromFolder: ${JSON.stringify(plugin)} } : {};
const listed = () => existsSync(records) ? Object.entries(JSON.parse(readFileSync(records, "utf8")).plugins).flatMap(([id, rows]) => rows.map(row => ({ id, enabled: true, ...row, ...folder }))) : [];
switch (args.slice(0, 3).join(" ")) {
  case "--version": console.log("2.0.0"); break;
  case "plugin list --json": console.log(JSON.stringify(listed())); break;
  case "plugin marketplace list": console.log(JSON.stringify([{ name: "cotal-mesh", source: "directory", path: ${JSON.stringify(market)} }])); break;
  case "plugin marketplace add": case "plugin marketplace update": case "plugin update cotal@cotal-mesh": break;
  case "plugin install cotal@cotal-mesh":
    writeFileSync(records, JSON.stringify({ version: 2, plugins: { "cotal@cotal-mesh": [{ scope: "user", version: current(), installPath: ${JSON.stringify(plugin)} }] } }));
    break;
  case "mcp remove --scope": writeFileSync(${JSON.stringify(join(home, ".claude.json"))}, "{}"); break;
  case "mcp add --scope": writeFileSync(${JSON.stringify(join(home, ".claude.json"))}, JSON.stringify({ mcpServers: { cotal: { command: args[6], args: args.slice(7) } } })); break;
  default: process.exit(1);
}
`;
  const restoreClaude = () => writeFileSync(claude, script, { mode: 0o700 });
  restoreClaude();
  return { home, market, plugin, records, claude, restoreClaude };
}
/** Every file under `dir` with its bytes and mode, to prove a read changed nothing. */
function snapshot(dir: string): string {
  const out: string[] = [];
  const walk = (path: string): void => {
    const stat = statSync(path);
    if (stat.isDirectory()) for (const entry of readdirSync(path).sort()) walk(join(path, entry));
    else out.push(`${path} ${stat.mode} ${readFileSync(path).toString("base64")}`);
  };
  walk(dir);
  return out.join("\n");
}
const records = (path: string) => JSON.parse(readFileSync(path, "utf8")) as { plugins: Record<string, Record<string, unknown>[]> };

/** Each cell prints one PASS or FAIL line, and a failed cell does not stop the ones after it, so the receipt shows
 *  every cell's result and the last line counts them. */
let passed = 0, failed = 0;
async function cell(name: string, run: () => Promise<void> | void): Promise<void> {
  try {
    await run();
    passed++;
    console.log(`PASS ${name}`);
    suite.check(name, true);
  } catch (error) {
    failed++;
    console.log(`FAIL ${name}: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`);
    suite.check(name, false);
  }
}

try {
  await cell("no installed_plugins.json: nothing is installed, so nothing is owed", () => {
    const home = join(root, "absent");
    mkdirSync(home);
    Object.assign(process.env, { HOME: home, USERPROFILE: home, COTAL_HOME: join(home, "cotal") });
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR;
    assert.equal(owed(), false);
  });

  await cell("a current user-scope install is not owed, and the read writes nothing and starts no process", async () => {
    const f = installed("current");
    await claudeSetupProvider.connector!.run({ cotal });
    rmSync(f.claude);
    const bytes = snapshot(f.home);
    assert.equal(owed(), false);
    assert.equal(snapshot(f.home), bytes, "no file under the home changed");
  });

  await cell("a stale release in the installed copy is owed", async () => {
    const f = installed("stale-release");
    await claudeSetupProvider.connector!.run({ cotal });
    const manifest = join(f.plugin, ".claude-plugin", "plugin.json");
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: "0.1.0+000000000000" }));
    assert.equal(owed(), true);
  });

  await cell("same release, drifted payload bytes is owed", async () => {
    const f = installed("drift");
    await claudeSetupProvider.connector!.run({ cotal });
    const hooks = join(f.plugin, "hooks");
    const file = readdirSync(hooks).find(name => name.endsWith(".js"))!;
    writeFileSync(join(hooks, file), `${readFileSync(join(hooks, file), "utf8")}\n// drift\n`);
    assert.equal(owed(), true);
  });

  await cell("an entry whose installed files are missing is owed", async () => {
    const f = installed("missing-files");
    await claudeSetupProvider.connector!.run({ cotal });
    rmSync(f.plugin, { recursive: true, force: true });
    assert.equal(owed(), true);
  });

  for (const order of ["stale-second", "stale-first"] as const) await cell(`a stale second active scope is owed whichever entry comes first (${order})`, async () => {
    const f = installed(`two-scopes-${order}`);
    await claudeSetupProvider.connector!.run({ cotal });
    const project = join(f.home, "project");
    const old = join(f.home, "old-copy");
    mkdirSync(project);
    cpSync(f.plugin, old, { recursive: true });
    const manifest = join(old, ".claude-plugin", "plugin.json");
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: "0.1.0+000000000000" }));
    const data = records(f.records);
    const user = data.plugins["cotal@cotal-mesh"]![0]!;
    const local = { scope: "local", projectPath: project, version: "0.1.0+000000000000", installPath: old };
    data.plugins["cotal@cotal-mesh"] = order === "stale-second" ? [user, local] : [local, user];
    writeFileSync(f.records, JSON.stringify(data));
    assert.equal(owed(), true);
  });

  await cell("a folder-backed entry with an old recorded version and a current resolved copy is current", async () => {
    const f = installed("folder-backed");
    await claudeSetupProvider.connector!.run({ cotal });
    const data = records(f.records);
    data.plugins["cotal@cotal-mesh"] = [{ scope: "user", version: "0.1.0", installPath: join(f.home, "gone"), readFromFolder: f.plugin }];
    writeFileSync(f.records, JSON.stringify(data));
    assert.equal(owed(), false);
  });

  await cell("Claude's record keeps naming the copy of its install while its listing names the folder: owed until a refresh has read that listing, then current", async () => {
    const f = installed("folder-in-listing");
    await claudeSetupProvider.connector!.run({ cotal });
    const cache = join(f.home, "cache-copy");
    cpSync(f.plugin, cache, { recursive: true });
    for (const copy of [cache, f.plugin]) {
      const manifest = join(copy, ".claude-plugin", "plugin.json");
      writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: "0.1.0+000000000000" }));
    }
    const data = records(f.records);
    data.plugins["cotal@cotal-mesh"] = [{ scope: "user", version: "0.1.0+000000000000", installPath: cache }];
    writeFileSync(f.records, JSON.stringify(data));
    writeFileSync(join(f.home, "loads-from-folder"), "");
    assert.equal(owed(), true, "the folder and the recorded copy are both old");
    await claudeSetupProvider.refresh!.run({ cotal });
    assert.equal(readFileSync(f.records, "utf8"), JSON.stringify(data), "the refresh left Claude's record naming the old copy");
    rmSync(f.claude);
    const bytes = snapshot(f.home);
    assert.equal(owed(), false, "Claude loads the folder, which is current");
    assert.equal(snapshot(f.home), bytes, "the read writes nothing");
    const manifest = join(f.plugin, ".claude-plugin", "plugin.json");
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: "0.1.0+000000000000" }));
    assert.equal(owed(), true, "control: an old folder is owed again");
  });

  await cell("a Claude that loads its own copy is asked about that copy, also after one that loaded the folder", async () => {
    const f = installed("folder-no-more");
    await claudeSetupProvider.connector!.run({ cotal });
    writeFileSync(join(f.home, "loads-from-folder"), "");
    await claudeSetupProvider.refresh!.run({ cotal });
    rmSync(join(f.home, "loads-from-folder"));
    await claudeSetupProvider.refresh!.run({ cotal });
    const cache = join(f.home, "cache-copy");
    cpSync(f.plugin, cache, { recursive: true });
    const manifest = join(cache, ".claude-plugin", "plugin.json");
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: "0.1.0+000000000000" }));
    const data = records(f.records);
    data.plugins["cotal@cotal-mesh"] = [{ scope: "user", version: "0.1.0+000000000000", installPath: cache }];
    writeFileSync(f.records, JSON.stringify(data));
    assert.equal(owed(), true);
  });

  await cell("an entry for a deleted project is skipped, as the refresh skips it", async () => {
    const f = installed("deleted-project");
    await claudeSetupProvider.connector!.run({ cotal });
    const data = records(f.records);
    data.plugins["cotal@cotal-mesh"]!.push({ scope: "local", projectPath: join(f.home, "deleted"), version: "0.1.0", installPath: join(f.home, "nowhere") });
    writeFileSync(f.records, JSON.stringify(data));
    assert.equal(owed(), false);
  });

  for (const bytes of ["{broken", "null", '{"plugins":[]}']) await cell(`a damaged record file cannot tell (${bytes.length} bytes), and is left as it is`, () => {
    const f = installed(`damaged-${bytes.length}`);
    writeFileSync(f.records, bytes);
    assert.equal(owed(), undefined);
    assert.equal(readFileSync(f.records, "utf8"), bytes);
  });

  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    await cell("an unreadable record file cannot tell", () => {
      const f = installed("unreadable-records");
      writeFileSync(f.records, '{"plugins":{}}');
      chmodSync(f.records, 0o000);
      try { assert.equal(owed(), undefined); } finally { chmodSync(f.records, 0o600); }
    });
    await cell("an installed copy that exists but cannot be read cannot tell, and is not called stale", async () => {
      const f = installed("unreadable-copy");
      await claudeSetupProvider.connector!.run({ cotal });
      chmodSync(f.plugin, 0o000);
      try { assert.equal(owed(), undefined); } finally { chmodSync(f.plugin, 0o700); }
    });
  }

  await cell("when no Claude executable can list plugins, the read still answers from the records and the bytes", async () => {
    const f = installed("no-listing");
    await claudeSetupProvider.connector!.run({ cotal });
    rmSync(f.claude);
    const manifest = join(f.plugin, ".claude-plugin", "plugin.json");
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: "0.1.0+000000000000" }));
    assert.equal(owed(), true, "a stale install is owed whatever the listing says");
  });

  // One pass finds no Claude executable to list plugins, a later pass finds one. The owed answer comes from Claude's records
  // and the installed bytes on both, so the first pass's deferral leaves the plugin as it was, the later pass refreshes it,
  // and once it reads current nothing is owed and the read writes nothing.
  await cell("listing unavailable on one pass, available on a later one: deferred and unchanged, then refreshed, then current with no further writes", async () => {
    const f = installed("later-pass");
    await claudeSetupProvider.connector!.run({ cotal });
    const manifest = join(f.plugin, ".claude-plugin", "plugin.json");
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version: "0.1.0+000000000000" }));
    rmSync(f.claude);
    assert.equal(owed(), true, "pass 1: the stale install is owed though nothing can list plugins");
    const plugin = snapshot(f.plugin), recorded = readFileSync(f.records, "utf8");
    await assert.rejects(async () => claudeSetupProvider.refresh!.run({ cotal }), (error: unknown) => {
      assert.equal((error as { name?: unknown }).name, "ConnectorRefreshDeferredError");
      assert.equal((error as { reason?: unknown }).reason, "executable-missing");
      return true;
    }, "pass 1: the refresh defers");
    assert.equal(snapshot(f.plugin), plugin, "pass 1: the installed plugin is unchanged");
    assert.equal(readFileSync(f.records, "utf8"), recorded, "pass 1: Claude's records are unchanged");
    assert.equal(owed(), true, "still owed after the deferral");
    f.restoreClaude();
    assert.equal(owed(), true, "pass 2: still owed when a listing is available");
    await claudeSetupProvider.refresh!.run({ cotal });
    assert.equal(owed(), false, "pass 2: confirmed current after the refresh");
    const settled = snapshot(f.home);
    assert.equal(owed(), false, "pass 3: nothing more is owed");
    assert.equal(snapshot(f.home), settled, "pass 3: the read writes nothing");
  });

  await cell("control: a copy that is already current is not owed with or without a listing, and nothing is written across both passes", async () => {
    const f = installed("current-both-passes");
    await claudeSetupProvider.connector!.run({ cotal });
    rmSync(f.claude);
    const bytes = snapshot(f.home);
    assert.equal(owed(), false, "no listing: current");
    f.restoreClaude();
    const withClaude = snapshot(f.home);
    assert.equal(owed(), false, "listing available: current");
    assert.equal(snapshot(f.home), withClaude, "the second read writes nothing");
    rmSync(f.claude);
    assert.equal(snapshot(f.home), bytes, "the home is as the first pass found it");
  });

  // An installed cotal entry with no marketplace copy for this release is owed, because the refresh writes that copy. It
  // cannot loop: once a refresh wrote the copy nothing is owed, and a refresh that cannot write it defers, leaves it owed
  // and writes nothing, so the retry is the automatic update's own cadence, not every read.
  if (process.platform !== "win32" && process.getuid?.() !== 0) await cell("no marketplace copy for this release is owed once: the refresh that writes it ends the debt, and one that cannot write it changes nothing", async () => {
    const f = installed("no-market-copy");
    await claudeSetupProvider.connector!.run({ cotal });
    rmSync(join(f.market, "cotal"), { recursive: true, force: true });
    assert.equal(owed(), true, "no copy for this release: owed");
    chmodSync(f.market, 0o500);
    try {
      const before = snapshot(f.home);
      await assert.rejects(async () => claudeSetupProvider.refresh!.run({ cotal }), (error: unknown) => (error as { name?: unknown }).name === "ConnectorRefreshDeferredError");
      assert.equal(snapshot(f.home), before, "a refresh that cannot write the copy writes nothing");
      assert.equal(owed(), true, "and it stays owed for a later pass");
    } finally { chmodSync(f.market, 0o700); }
    await claudeSetupProvider.refresh!.run({ cotal });
    assert.equal(owed(), false, "the refresh wrote the copy: nothing is owed");
    const settled = snapshot(f.home);
    assert.equal(owed(), false, "the next read is still current");
    assert.equal(snapshot(f.home), settled, "and writes nothing");
  });

  await cell("the skills plugin alone is read the same way: a stale copy is owed", async () => {
    const f = installed("skills-only");
    const copy = join(f.market, "cotal-skills");
    mkdirSync(join(copy, ".claude-plugin"), { recursive: true });
    writeFileSync(join(copy, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "cotal-skills", version: "0.1.0" }));
    writeFileSync(f.records, JSON.stringify({ version: 2, plugins: { "cotal-skills@cotal-mesh": [{ scope: "user", version: "0.1.0", installPath: copy }] } }));
    assert.equal(owed(), true);
  });
} finally {
  for (const key of keys) {
    if (before[key] === undefined) delete process.env[key];
    else process.env[key] = before[key];
  }
  rmSync(root, { recursive: true, force: true });
}
console.log(`refresh-owed: ${passed} passed, ${failed} failed, 0 not reached`);
suite.finish();
