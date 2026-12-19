/**
 * MCP changes on a Claude Code seat (SPEC 13.22, revision 17) against a temporary config file and a
 * fake control pipe. Every case runs with its control in the same run; secret-shaped values are canaries.
 *
 * Run: pnpm smoke:claude-mcp-change
 */
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { Confidential, McpRefused } from "@cotal-ai/connector-core";
import { claudeMcp, claudeServerConfig, writeUserServer } from "../src/mcp-change.js";

const { check, finish } = createSuite();
const CANARY = "canary-7f3c1e9a-not-a-secret";
const key = (n: number) => `key${String(n).padStart(13, "0")}`;
const defn = (over: Record<string, unknown> = {}) => ({
  name: "docs", server: { transport: "http", url: "https://mcp.example.test/x", headers: { Authorization: { value: `Bearer ${CANARY}` } } }, ...over,
});

// ── Claude Code saved writer ──
console.log("\nclaude saved");
{
  const dir = mkdtempSync(join(tmpdir(), "cotal-mcp-claude-"));
  const file = join(dir, ".claude.json");
  writeFileSync(file, JSON.stringify({ theme: "dark", mcpServers: { keep: { type: "stdio", command: "keep" } } }), { mode: 0o644 });
  const ev = writeUserServer(file, "docs", claudeServerConfig(defn() as never), false);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  check("a saved create writes the user entry, keeps unrelated keys and the other server, and proves it next start",
    ev.durable === "proved" && ev.live === "next-start" && saved.theme === "dark" && saved.mcpServers.keep.command === "keep" && saved.mcpServers.docs.headers.Authorization === `Bearer ${CANARY}`);
  check("the file is owner-only after the write", process.platform === "win32" || (statSync(file).mode & 0o077) === 0);
  let refused: unknown;
  try { claudeServerConfig(defn({ server: { transport: "http", url: "https://a.test", headers: { X: { value: "${HOME}" } } } }) as never); } catch (e) { refused = e; }
  check("a value with ${ is refused field-unsupported; a ref becomes ${NAME}",
    refused instanceof McpRefused && refused.reason === "field-unsupported"
    && (claudeServerConfig({ name: "a", server: { transport: "stdio", command: "s", env: { T: { ref: "MY_T" } } } }) as { env: Record<string, string> }).env.T === "${MY_T}");
  const removed = writeUserServer(file, "docs", undefined, true);
  check("a saved remove deletes only that entry", removed.durable === "proved" && !("docs" in JSON.parse(readFileSync(file, "utf8")).mcpServers) && "keep" in JSON.parse(readFileSync(file, "utf8")).mcpServers);
  const strict = claudeMcp({ exclusive: true, rowName: () => undefined, file: () => file }).cells();
  const interactive = claudeMcp({ exclusive: false, rowName: () => undefined, file: () => file }).cells();
  check("an interactive seat offers saved create and remove next start; an exclusive-MCP seat locks them",
    interactive.templates.every((x) => x.availability === "enabled" && x.persistence.map((p) => `${p.value}:${p.effect}`).join() === "saved:next-start")
    && strict.templates.every((x) => typeof x.availability === "object"));
  check("enable and disable are locked on Claude Code with the per-project reason",
    interactive.changes.filter((c) => c.op !== "remove").every((c) => typeof c.availability === "object" && /per project/.test(c.availability.locked)));
  const asked: unknown[] = [];
  const live = new Set<string>();
  const structured = claudeMcp({ exclusive: false, file: () => file, rowName: () => undefined,
    ask: async (r) => { asked.push(r); live.clear(); for (const n of Object.keys((r as { servers: object }).servers)) live.add(n); return {}; },
    liveNames: async () => new Set(live) });
  const sess = await structured.apply({ key: key(1), op: "create", persistence: "session", definition: new Confidential(defn() as never) });
  check("a structured session create sends mcp_set_servers with the set Cotal added and proves it live",
    sess.live === "proved" && (asked[0] as { subtype: string }).subtype === "mcp_set_servers" && structured.added().has("docs"));
}

finish();
