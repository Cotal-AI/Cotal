/**
 * Lists the `/config` rows the installed Claude Code's mods API answers `$.config.list()` with: each
 * row's key, kind and lock, never its value. It answers whether a permission-mode, model or effort row
 * exists for `$.config.set`. A probe, not a gate: it is neither a `*.test.ts` that `claude plugin test`
 * collects with the command mod's cells nor a `*.smoke.ts` a gate runs.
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
    "",
  ].join("\n"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("CLAUDE") && !key.startsWith("ANTHROPIC_")));
  const run = spawnSync("claude", ["plugin", "test", plugin], { encoding: "utf8", env: { ...env, CLAUDE_CONFIG_DIR: join(root, "config") }, timeout: 120_000 });
  const version = spawnSync("claude", ["--version"], { encoding: "utf8", env }).stdout.trim();
  process.stdout.write(`claude ${version}\n${run.stdout}${run.stderr}`);
  const line = `${run.stdout}${run.stderr}`.split("\n").find((l) => l.includes("CONFIG-ROWS "));
  console.log(line ? `config rows probe: ${line.slice(line.indexOf("CONFIG-ROWS ") + 12)}` : "config rows probe: no rows line");
  process.exitCode = run.status === 0 && line ? 0 : 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
