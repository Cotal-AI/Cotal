/**
 * Checks the installed Claude Code's mods API against what the interactive seat's command mod calls.
 * It lists the `/config` rows `$.config.list()` answers with (each row's key, kind and lock, never its
 * value), which says whether a permission-mode, model or effort row exists for `$.config.set`, and it
 * reports the type of each engine value the mod reads (`mode`, `servers`, `plugins`). A probe, not a
 * gate: it is neither a `*.test.ts` that `claude plugin test` collects with the command mod's cells
 * nor a `*.smoke.ts` a gate runs.
 * Run: tsx extensions/connector-claude-code/smoke/config-rows.probe.ts
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "cotal-config-rows-"));
try {
  const plugin = join(root, "plugin");
  mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
  mkdirSync(join(plugin, "hooks"), { recursive: true });
  writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "config-rows-probe", version: "0.0.0" }));
  writeFileSync(join(plugin, "hooks", "hooks.json"), JSON.stringify({ modules: ["./index.js"] }));
  writeFileSync(join(plugin, "hooks", "index.js"), "export function register() {}\n");
  writeFileSync(join(plugin, "rows.test.ts"), [
    "import { expect, test } from 'claude-code/testing'",
    "test('config rows', async ($) => {",
    "  const rows = await $.config.list()",
    "  console.log('CONFIG-ROWS ' + JSON.stringify(rows.map((r) => [r.key, r.kind, r.isLocked, r.options ?? null])))",
    "  expect(Array.isArray(rows)).toBe(true)",
    "})",
    "test('engine values', async ($) => {",
    "  const kind = (v) => (Array.isArray(v) ? 'array' : v === undefined ? 'undefined' : typeof v)",
    "  const mode = (await $.state.get({ plugin: 'engine', key: 'mode' })).value",
    "  const servers = (await $.state.get({ plugin: 'engine', key: 'servers' })).value",
    "  const plugins = (await $.state.get({ plugin: 'engine', key: 'plugins' })).value",
    "  console.log('ENGINE-VALUES ' + JSON.stringify({ mode: kind(mode), servers: kind(servers), plugins: kind(plugins) }))",
    "  expect(typeof mode).toBe('string')",
    "})",
    "",
  ].join("\n"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("CLAUDE") && !key.startsWith("ANTHROPIC_")));
  const run = spawnSync("claude", ["plugin", "test", plugin], { encoding: "utf8", env: { ...env, CLAUDE_CONFIG_DIR: join(root, "config") }, timeout: 120_000 });
  const version = spawnSync("claude", ["--version"], { encoding: "utf8", env }).stdout.trim();
  process.stdout.write(`claude ${version}\n${run.stdout}${run.stderr}`);
  const lines = `${run.stdout}${run.stderr}`.split("\n");
  const found = (tag: string) => lines.find((l) => l.includes(`${tag} `));
  const rows = found("CONFIG-ROWS");
  const engine = found("ENGINE-VALUES");
  console.log(rows ? `config rows probe: ${rows.slice(rows.indexOf("CONFIG-ROWS ") + 12)}` : "config rows probe: no rows line");
  console.log(engine ? `engine values probe: ${engine.slice(engine.indexOf("ENGINE-VALUES ") + 14)}` : "engine values probe: no engine line");
  process.exitCode = run.status === 0 && rows && engine ? 0 : 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
