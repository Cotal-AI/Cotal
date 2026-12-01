import assert from "node:assert/strict";
import { AGENT_CONTRACTS, nativeRowDefect, type NativeKind, type NativeRow } from "@cotal-ai/core";
import { structuredNative } from "../src/structured-native.js";

const hidden = "fixture-secret-value";
const accountKey = { apiKey: hidden };
const mcpServers = [
  { name: "cotal", status: "connected", config: { type: "stdio", command: "/private/bridge", env: accountKey }, tools: [{ description: hidden }] },
  { name: "Unavailable", status: "failed", config: { type: "http", url: `https://example.invalid/${hidden}` }, error: hidden },
  { name: "Authorization", status: "needs-auth", config: { type: "sse", token: hidden } },
];
const replies: Record<string, Record<string, unknown>> = {
  mcp_status: { mcpServers },
  get_context_usage: { totalTokens: 14, maxTokens: 100 },
  get_settings: { applied: { effort: "high", model: hidden, secrets: accountKey } },
};
const called: string[] = [];
const native = structuredNative(async ({ subtype }) => {
  called.push(subtype);
  const reply = replies[subtype];
  if (!reply) throw new Error("Native read refused.");
  return reply;
}, () => "default");

assert.deepEqual([...native.kinds], ["mcp", "limits", "settings"]);
assert.equal(native.act, undefined);
assert.equal(native.actions, undefined);

function checkRows(kind: NativeKind, items: readonly NativeRow[]): void {
  const reply = { runtime: { id: "test-runtime", startedAt: 1 }, kind, revision: "test-revision-1234", items };
  assert.equal(AGENT_CONTRACTS["native-controls"].output.validate(reply), true);
  for (const row of items) assert.equal(nativeRowDefect(kind, row), undefined);
}

const first = await native.read({ kind: "mcp", limit: 1 });
assert.ok(first.next);
const second = await native.read({ kind: "mcp", limit: 1, position: first.next });
assert.equal(second.snapshot, first.snapshot);
assert.ok(second.next);
const third = await native.read({ kind: "mcp", limit: 1, position: second.next });
assert.equal(third.snapshot, first.snapshot);
assert.equal(third.next, undefined);
const inventory = [...first.items, ...second.items, ...third.items];
assert.equal(new Set(inventory.map((row) => row.id)).size, 3);
assert.equal(new Set(inventory.map((row) => row.title)).size, 3);
checkRows("mcp", inventory);
assert.ok(inventory.some((row) => "connection" in row && row.connection === "needs-auth"));
assert.ok(inventory.some((row) => "connection" in row && row.connection === "failed"));
assert.ok(inventory.some((row) => "tools" in row && row.tools === 1));
assert.doesNotMatch(JSON.stringify(inventory), new RegExp(`${hidden}|/private/bridge|example\\.invalid`));

mcpServers[1]!.status = "pending";
const changed = await native.read({ kind: "mcp", limit: 20 });
assert.notEqual(changed.snapshot, first.snapshot);
assert.deepEqual(changed.items.map((row) => row.id), inventory.map((row) => row.id));
assert.ok(changed.items.some((row) => "connection" in row && row.connection === "connecting"));

const limits = await native.read({ kind: "limits", limit: 20 });
assert.equal(limits.items.length, 1);
checkRows("limits", limits.items);
assert.match(JSON.stringify(limits.items[0]), /"used":14,"limit":100/);
replies.get_context_usage = { totalTokens: 101, maxTokens: 100 };
await assert.rejects(native.read({ kind: "limits", limit: 20 }), /valid context token counts/);

const settings = await native.read({ kind: "settings", limit: 20 });
assert.deepEqual(settings.items.map((row) => "setting" in row && row.setting), ["permission-mode", "effort"]);
checkRows("settings", settings.items);
assert.doesNotMatch(JSON.stringify(settings.items), new RegExp(hidden));
assert.ok(settings.items.every((row) => "editable" in row && row.editable === false));

replies.mcp_status = { mcpServers: [] };
assert.deepEqual((await native.read({ kind: "mcp", limit: 20 })).items, []);
replies.mcp_status = {};
await assert.rejects(native.read({ kind: "mcp", limit: 20 }), /bounded MCP inventory/);
delete replies.get_settings;
await assert.rejects(native.read({ kind: "settings", limit: 20 }), /Native read refused/);
await assert.rejects(native.read({ kind: "history", resourceId: "foreign-private-session", limit: 20 }), /does not serve/);
assert.ok(called.every((name) => ["get_settings", "get_context_usage", "mcp_status"].includes(name)));

console.log("structured-native.smoke: 5 groups passed (catalog, paging and privacy, usage, settings, refusal)");
