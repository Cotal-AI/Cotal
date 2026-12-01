import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_CONTRACTS, AGENT_NATIVE_HISTORY_TEXT_MAX, nativeRowDefect, type NativeKind, type NativeRow } from "@cotal-ai/core";
import { claudeLocalStore, claudeRecordRevision, claudeRecordSnapshot } from "../src/saved-session-record.js";
import { claudeHistoryRow } from "../src/structured-history-rows.js";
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
  get_settings: { applied: { effort: "high", model: hidden, secrets: accountKey } },
};
const called: string[] = [];
const native = structuredNative(async ({ subtype }) => {
  called.push(subtype);
  const reply = replies[subtype];
  if (!reply) throw new Error("Native read refused.");
  return reply;
}, () => "default");

assert.deepEqual([...native.kinds], ["mcp", "settings"]);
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
await assert.rejects(native.read({ kind: "limits", limit: 20 }), /does not serve/);
assert.ok(called.every((name) => ["get_settings", "mcp_status"].includes(name)));

const sessionId = "aade6c98-ea3f-4f4d-8d37-2b7c0e76a4a8";
const messageId = "d59fd1fb-b8b5-48ef-b31d-cd76daef67a4";
const opaqueMessageId = "opaque-history-row-1234";
const message = (content: unknown) => ({
  type: "assistant", session_id: sessionId, uuid: messageId,
  message: { role: "assistant", content, apiKey: hidden },
});
const projectHistory = (raw: unknown) => claudeHistoryRow(raw, sessionId, (uuid) => {
  assert.equal(uuid, messageId);
  return opaqueMessageId;
});
const reply = projectHistory(message([
  { type: "thinking", thinking: hidden },
  { type: "text", text: "A\u0000B\nC" },
  { type: "tool_use", input: { value: hidden } },
  { type: "text", text: "D\u2028E" },
]));
assert.ok(reply);
assert.deepEqual(reply, { id: opaqueMessageId, title: "Assistant message", scope: "session", actions: [],
  role: "assistant", text: "A B\nC\nD E" });
checkRows("history", [reply]);
assert.equal(projectHistory(message([{ type: "tool_result", content: hidden }])), undefined);
assert.equal(projectHistory({ ...message(hidden), type: "system" }), undefined);
assert.throws(() => projectHistory({ ...message("answer"), session_id: messageId }), /expected session/);
assert.throws(() => projectHistory({ ...message("answer"), type: "user" }), /mismatched message role/);
assert.throws(() => projectHistory(message([{ type: "text", text: false }])), /invalid text block/);

const long = projectHistory(message("🙂".repeat(AGENT_NATIVE_HISTORY_TEXT_MAX + 1)));
assert.ok(long?.cut);
assert.equal([...long.text].length, AGENT_NATIVE_HISTORY_TEXT_MAX);
checkRows("history", [long]);
if (process.platform === "linux") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "claude-history-custody-")));
  try {
    const cwd = join(root, "exact"), otherCwd = join(root, "other"), profile = join(root, "profile");
    await mkdir(profile);
    const store = await claudeLocalStore(cwd, { CLAUDE_CONFIG_DIR: profile });
    assert.ok(store);
    await mkdir(store.project, { recursive: true });
    const path = join(store.project, `${sessionId}.jsonl`);
    const nativeMessage = (folder: string, id = sessionId) => JSON.stringify({ type: "user", cwd: folder, sessionId: id });
    const clean = `${nativeMessage(cwd)}\n`;
    await writeFile(path, clean);
    const snapshot = await claudeRecordSnapshot(store, cwd, sessionId);
    assert.equal(snapshot?.bytes.toString(), clean);
    assert.equal(snapshot?.revision, await claudeRecordRevision(store, cwd, sessionId));

    const padding = JSON.stringify({ type: "metadata", text: "x".repeat(64 * 1024) });
    for (const foreign of [nativeMessage(otherCwd), nativeMessage(cwd, messageId)]) {
      await writeFile(path, `${clean}${padding}\n${foreign}\n`);
      assert.ok(await claudeRecordRevision(store, cwd, sessionId));
      assert.equal(await claudeRecordSnapshot(store, cwd, sessionId), undefined);
    }
    await writeFile(path, clean.trimEnd());
    assert.equal(await claudeRecordSnapshot(store, cwd, sessionId), undefined);
    await writeFile(path, `${clean}${"x".repeat(1024 * 1024)}\n`);
    assert.equal(await claudeRecordSnapshot(store, cwd, sessionId), undefined);

    await writeFile(path, clean);
    const alias = join(root, "alias");
    await link(path, alias);
    assert.equal(await claudeRecordSnapshot(store, cwd, sessionId), undefined);
    await rm(path);
    await symlink(alias, path);
    assert.equal(await claudeRecordSnapshot(store, cwd, sessionId), undefined);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}
console.log(`structured-native.smoke: 5 groups passed (catalog, paging and privacy, settings, refusal, history projection); Linux snapshot custody ${process.platform === "linux" ? "passed" : "skipped"}`);
