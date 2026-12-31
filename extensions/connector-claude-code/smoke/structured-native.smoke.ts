import nodeAssert from "node:assert/strict";
import { link, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, symlink, truncate, utimes, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { AGENT_CONTRACTS, AGENT_NATIVE_HISTORY_TEXT_MAX, nativeRowDefect, type LaunchOpts, type NativeKind, type NativeRow } from "@cotal-ai/core";
import { claudeLocalStore, claudeRecordRevision, claudeRecordSnapshot } from "../src/saved-session-record.js";
import { retainClaudePickerFork, reopenClaudePickerFork } from "../src/retained-picker-fork.js";
import { newClaudeCopyTemp } from "../src/saved-copy-temps.js";
import { projectClaudeSavedSessions } from "../src/saved-sessions.js";
import { claudeCheckpointRow, claudeHistoryRow } from "../src/structured-history-rows.js";
import { structuredNative } from "../src/structured-native.js";
import { structuredExtensions } from "../src/structured-extensions.js";
import { structuredTasks } from "../src/structured-tasks.js";
import { StructuredOptions, structuredModelChoices } from "../src/structured-commands.js";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;

const hidden = "fixture-secret-value";
const accountKey = { apiKey: hidden };
const opus = { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-5-5", supportsEffort: true,
  supportedEffortLevels: ["medium", "high", "unsupported"], provider: accountKey };
assert.deepEqual(structuredModelChoices([opus, { value: "haiku", supportsEffort: false }]),
  [{ model: "opus", variants: ["medium", "high"] }, { model: "haiku", variants: [] }]);
assert.equal(structuredModelChoices([opus, opus]), undefined);
assert.equal(structuredModelChoices([{ ...opus, value: "claude/opus" }]), undefined);
assert.equal(structuredModelChoices([{ ...opus, supportedEffortLevels: "high" }]), undefined);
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

assert.deepEqual([...native.kinds], ["mcp", "settings", "rules", "hooks"]);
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

// The permission mode is asked for each time. One that cannot be read is unknown, never the last one, and is not written over.
{
  let mode = "default", answers = true, breaks = false;
  const sent: string[] = [];
  const options = new StructuredOptions(async (request) => {
    sent.push(request.subtype);
    if (request.subtype === "set_permission_mode") { mode = String(request.mode); answers = !breaks; return { mode }; }
    if (!answers) throw new Error("Claude Code did not answer.");
    return { current_permission_mode: mode };
  }, { "permission-mode": ["default", "acceptEdits", "plan"] });
  options.observe("default");
  const shown = async (): Promise<unknown> => { const read = await options.options(); return read.supported ? read.options[0]!.value : "unknown"; };
  const write = (value: string): Promise<string> => options.setOption("permission-mode", value).then(() => "confirmed", (error: Error) => error.message);
  const seen: Record<string, unknown> = { atStart: await shown() };
  mode = "plan";
  seen.movedInClaude = await shown();
  seen.written = [await write("default"), await shown()];
  breaks = true;
  seen.notConfirmed = [await write("acceptEdits"), await shown()];
  const before = sent.length;
  seen.unreadable = [await write("default"), sent.slice(before).includes("set_permission_mode")];
  answers = true;
  seen.readableAgain = await shown();
  assert.deepEqual(seen, {
    atStart: "default", movedInClaude: "plan", written: ["confirmed", "default"],
    notConfirmed: ["Claude Code did not confirm the permission mode it applied.", "unknown"],
    unreadable: ["Claude Code does not say which permission mode it is in, so it was not changed.", false],
    readableAgain: "acceptEdits",
  });
}

// Full access is only given at the start. A running seat shows it while it is in it, and is never switched to it.
{
  let mode = "bypassPermissions";
  const sent: string[] = [];
  const options = new StructuredOptions(async (request) => {
    if (request.subtype === "set_permission_mode") { mode = String(request.mode); sent.push(mode); return { mode }; }
    return { current_permission_mode: mode };
  }, { "permission-mode": ["bypassPermissions", "default", "auto"] });
  const shown = async (): Promise<unknown> => { const read = await options.options(); return read.supported ? [read.options[0]!.value, read.options[0]!.choices.map((choice) => choice.name)] : "unknown"; };
  const write = (value: string): Promise<string> => options.setOption("permission-mode", value).then(() => "confirmed", (error: Error) => error.message);
  const atStart = await shown(), left = await write("default");
  assert.deepEqual({ atStart, left, after: await shown(), back: await write("bypassPermissions"), stays: await shown(), sent }, {
    atStart: ["bypassPermissions", ["Default", "Auto", "Full access"]], left: "confirmed", after: ["default", ["Default", "Auto"]],
    back: "Claude Code only gets Full access when the agent starts.", stays: ["default", ["Default", "Auto"]], sent: ["default"],
  });
}
// A seat that can go to no other mode says so, and takes no write then. Leaving Full access can take the last other one away.
{
  const locked = async (fixed: string[], ...writes: string[]): Promise<unknown[]> => {
    let mode = fixed[0]!, sent = 0;
    const options = new StructuredOptions(async (request) => {
      if (request.subtype === "set_permission_mode") { mode = String(request.mode); sent++; }
      return request.subtype === "set_permission_mode" ? { mode } : { current_permission_mode: mode };
    }, { "permission-mode": fixed }), seen: unknown[] = [];
    const look = async (): Promise<void> => { const read = await options.options(); seen.push(read.supported && [read.options[0]!.value, read.options[0]!.locked !== undefined]); };
    await look();
    for (const value of writes) {
      const before = sent, code = await options.setOption("permission-mode", value).then(() => undefined, (error: { code?: string }) => error.code);
      if (code !== undefined) seen.push([code, sent - before]);
      await look();
    }
    return seen;
  };
  assert.deepEqual(await locked(["bypassPermissions", "default"], "default", "default"), [["bypassPermissions", false], ["default", true], ["failed-precondition", 0], ["default", true]]);
  assert.deepEqual(await locked(["bypassPermissions", "default", "auto"], "default", "auto"), [["bypassPermissions", false], ["default", false], ["auto", false]]);
  assert.deepEqual([await locked(["bypassPermissions"]), await locked(["default"], "default"), await locked(["default", "default"])], [[["bypassPermissions", true]], [["default", true], ["failed-precondition", 0], ["default", true]], [["default", true]]]);
}
// The one mode left to choose is not always the one in force. Then nothing is locked, and going there is a change.
{
  let mode = "plan", sent = 0;
  const options = new StructuredOptions(async (request) => {
    if (request.subtype !== "set_permission_mode") return { current_permission_mode: mode };
    mode = String(request.mode); sent++;
    return { mode };
  }, { "permission-mode": ["bypassPermissions", "default"] });
  const look = async (): Promise<unknown> => { const read = await options.options(); return read.supported && [read.options[0]!.value, read.options[0]!.choices.map((choice) => choice.value), read.options[0]!.locked !== undefined]; };
  const before = await look();
  await options.setOption("permission-mode", "default");
  assert.deepEqual([before, sent, await look()], [["plan", ["default"], false], 1, ["default", ["default"], true]]);
}

const settings = await native.read({ kind: "settings", limit: 20 });
assert.deepEqual(settings.items.map((row) => "setting" in row && row.setting), ["permission-mode", "effort"]);
// A seat that started without the folder's own settings says so in the same list.
{
  const without = await structuredNative(async () => replies.get_settings!, () => "default", undefined, undefined, undefined, undefined, false).read({ kind: "settings", limit: 20 });
  checkRows("settings", without.items);
  assert.deepEqual(without.items.map((row) => "setting" in row && [row.setting, row.value, row.scope, row.editable]), [
    ["permission-mode", "default", "session", false], ["folder-settings", false, "project", false], ["effort", "high", "session", false],
  ]);
}
const effective = { autoMemoryEnabled: false, showTurnDuration: true, spinnerTipsEnabled: false, autoUpdatesChannel: "stable",
  customSettings: hidden, env: accountKey };
replies.get_settings = { ...replies.get_settings, effective, sources: [{ path: `/private/${hidden}`, settings: effective }] };
const configured = await native.read({ kind: "settings", limit: 20 });
checkRows("settings", configured.items);
assert.deepEqual(configured.items.map((row) => "setting" in row && [row.setting, row.value]), [
  ["permission-mode", "default"], ["effort", "high"], ["auto-memory", false], ["show-turn-duration", true], ["spinner-tips", false], ["update-channel", "stable"],
]);
assert.doesNotMatch(JSON.stringify(configured.items), new RegExp(`${hidden}|/private/|customSettings`));
assert.ok(configured.items.every((row) => "editable" in row && row.editable === false && row.actions.length === 0 && row.scope === "session"));
replies.get_settings = { ...replies.get_settings, effective: { ...effective, autoMemoryEnabled: true, showTurnDuration: "true", autoUpdatesChannel: hidden } };
const updated = await native.read({ kind: "settings", limit: 20 });
assert.notEqual(updated.snapshot, configured.snapshot);
assert.deepEqual(updated.items.map((row) => "setting" in row && [row.setting, row.value]), [
  ["permission-mode", "default"], ["effort", "high"], ["auto-memory", true], ["spinner-tips", false],
]);
assert.equal(updated.items[2]?.id, configured.items[2]?.id);

replies.mcp_status = { mcpServers: [] };
assert.deepEqual((await native.read({ kind: "mcp", limit: 20 })).items, []);
replies.mcp_status = {};
await assert.rejects(native.read({ kind: "mcp", limit: 20 }), /bounded MCP inventory/);
delete replies.get_settings;
await assert.rejects(native.read({ kind: "settings", limit: 20 }), /Native read refused/);
await assert.rejects(native.read({ kind: "history", resourceId: "foreign-private-session", limit: 20 }), /does not serve/);
await assert.rejects(native.read({ kind: "limits", limit: 20 }), /does not serve/);
assert.ok(called.every((name) => ["get_settings", "mcp_status"].includes(name)));

const ruleFixtures = [
  { source: "userSettings", behavior: "allow", rule: "Read" },
  { source: "projectSettings", behavior: "deny", rule: `Write(/private/${hidden})` },
  { source: "localSettings", behavior: "ask", rule: `mcp__${hidden}__create` },
  { source: "flagSettings", behavior: "deny", rule: `Bash(${hidden})` },
  { source: "cliArg", behavior: "deny", rule: "EnterPlanMode" },
];
replies.list_permission_rules = { state: { rules: ruleFixtures, originalCwd: "/private/workspace" } };
const rulePage = await native.read({ kind: "rules", limit: 10 });
checkRows("rules", rulePage.items);
assert.equal(rulePage.items.length, 5);
assert.ok(rulePage.items.some((row) => row.title === "Read" && row.scope === "profile" && "effect" in row && row.effect === "allow"));
assert.ok(rulePage.items.some((row) => row.title === "Write" && row.scope === "project" && "effect" in row && row.effect === "deny"));
assert.ok(rulePage.items.some((row) => row.title === "MCP tool" && row.scope === "project" && "effect" in row && row.effect === "ask"));
assert.ok(rulePage.items.some((row) => row.title === "Bash" && row.scope === "session"));
assert.ok(rulePage.items.some((row) => row.title === "EnterPlanMode" && row.scope === "session" && "effect" in row && row.effect === "deny"));
assert.ok(rulePage.items.every((row) => !row.actions.length && "editable" in row && !row.editable));
assert.doesNotMatch(JSON.stringify(rulePage), /fixture-secret|\/private\//);
ruleFixtures.reverse();
const policyFirst = await native.read({ kind: "rules", limit: 3 });
assert.equal(policyFirst.snapshot, rulePage.snapshot);
assert.ok(policyFirst.next);
const policySecond = await native.read({ kind: "rules", limit: 3, position: policyFirst.next });
assert.deepEqual([...policyFirst.items, ...policySecond.items], rulePage.items);
replies.list_permission_rules = { state: { rules: [{ ...ruleFixtures[0], source: hidden }] } };
await assert.rejects(native.read({ kind: "rules", limit: 20 }), /policy source this connector cannot place/);
replies.list_permission_rules = { state: { rules: [] } };
assert.deepEqual((await native.read({ kind: "rules", limit: 20 })).items, []);

const hook = { event: "PreToolUse", source: "projectSettings", matcher: hidden, command: `/private/${hidden}` };
replies.get_hooks_listing = { events: ["PreToolUse", "PostToolUse"], hooks: [hook, hook] };
const hookPage = await native.read({ kind: "hooks", limit: 20 });
checkRows("hooks", hookPage.items);
assert.equal(hookPage.items.length, 2);
assert.notEqual(hookPage.items[0]?.id, hookPage.items[1]?.id);
assert.ok(hookPage.items.every((row) => "event" in row && row.event === "PreToolUse" && row.scope === "project" && !row.actions.length && !row.editable && !("enabled" in row)));
assert.doesNotMatch(JSON.stringify(hookPage), /fixture-secret|\/private\/|PostToolUse|matcher/);
replies.get_hooks_listing = { hooks: Array(513).fill(hook) };
await assert.rejects(native.read({ kind: "hooks", limit: 20 }), /bounded policy list/);
replies.get_hooks_listing = { hooks: [{ ...hook, event: "PreToolUse\n" }] };
await assert.rejects(native.read({ kind: "hooks", limit: 20 }), /invalid hook event/);
replies.get_hooks_listing = { hooks: [], events: ["PreToolUse"] };
assert.deepEqual((await native.read({ kind: "hooks", limit: 20 })).items, []);

const init = { type: "system", subtype: "init", session_id: "target", cwd: "/workspace", claude_code_version: "2.1.332" };
const extensionSnapshot = structuredExtensions("target", "/workspace");
const passive = structuredNative(async () => { throw new Error("Reads must not call native control"); }, () => "default", undefined, extensionSnapshot);
let changes = 0;
passive.watchNative?.(() => { changes++; });
const extensions = () => passive.read({ kind: "extensions", limit: 10 });
for (const frame of [{ ...init, plugins: [] }, { ...init, cwd: "/sibling", plugins: [], skills: [] },
  { ...init, session_id: "other", plugins: [], skills: [] }, { ...init, parent_tool_use_id: "subagent", plugins: [], skills: [] },
  { ...init, plugins: [], skills: Array(257).fill("skill") }, { ...init, plugins: [{ name: "/private/path" }], skills: [] }]) {
  extensionSnapshot.observe(frame);
  assert.ok(!passive.kinds.has("extensions"));
  await assert.rejects(extensions(), /has not reported/);
}
extensionSnapshot.observe({ ...init, plugins: [{ name: "plugin", path: "/private/path", version: hidden }, { name: "plugin" }, { name: "https://bad.test" }],
  skills: ["plugin:greet", "greet", "bad\n", "/private/skill"], slash_commands: ["not-a-skill"], plugin_errors: [{ message: hidden }] });
assert.ok(passive.kinds.has("extensions"));
const observed = await extensions();
checkRows("extensions", observed.items);
assert.deepEqual(observed.items.map((row) => row.title), ["greet", "plugin", "plugin:greet"]);
assert.doesNotMatch(JSON.stringify(observed), /fixture-secret|private\/|not-a-skill|https:/);
assert.ok(observed.items.every((row) => row.scope === "session" && !row.actions.length && !("enabled" in row) && !("version" in row) && !("origin" in row)));
extensionSnapshot.observe({ ...init, plugins: [], skills: [] });
assert.deepEqual(await extensions(), observed);
assert.equal(changes, 1);
const emptySnapshot = structuredExtensions("target", "/workspace");
emptySnapshot.observe({ ...init, plugins: [], skills: [] });
const emptyNative = structuredNative(async () => { throw new Error("No native call"); }, () => "default", undefined, emptySnapshot);
assert.ok(emptyNative.kinds.has("extensions"));
assert.deepEqual((await emptyNative.read({ kind: "extensions", limit: 10 })).items, []);

const taskSnapshot = structuredTasks("target");
const taskNative = structuredNative(async () => { throw new Error("Task reads must not call native control"); }, () => "default", undefined, undefined, taskSnapshot);
const tasks = () => taskNative.read({ kind: "tasks", limit: 10 });
let taskChanges = 0;
taskNative.watchNative?.(() => { taskChanges++; });
assert.ok(taskNative.kinds.has("tasks"));
assert.deepEqual((await tasks()).items, []);
const task = { task_id: "private-native-task-id", run_id: "private-native-run-id", task_type: "local_bash", description: hidden,
  output_file: "/private/task-output", parent_task_id: "private-parent" };
const taskFrame = { type: "system", subtype: "background_tasks_changed", session_id: "target", tasks: [task] };
for (const frame of [{ ...taskFrame, session_id: "other" }, { ...taskFrame, parent_tool_use_id: "subagent" }, { ...taskFrame, subtype: "task_started" }]) taskSnapshot.observe(frame);
assert.equal(taskChanges, 0);
taskSnapshot.observe(taskFrame);
const runningTask = await tasks();
checkRows("tasks", runningTask.items);
assert.equal(runningTask.items.length, 1);
assert.deepEqual(runningTask.items[0], { id: runningTask.items[0]?.id, title: "Background task", scope: "session", taskType: "background", state: "running", actions: [] });
assert.doesNotMatch(JSON.stringify(runningTask), /fixture-secret|private/);
taskSnapshot.observe({ ...taskFrame, tasks: [{ ...task, description: "changed private description" }] });
assert.deepEqual(await tasks(), runningTask);
assert.equal(taskChanges, 1);
taskSnapshot.observe({ ...taskFrame, tasks: [task, task] });
await assert.rejects(tasks(), /bounded background task view/);
assert.equal(taskChanges, 2);
taskSnapshot.observe({ ...taskFrame, tasks: [] });
assert.deepEqual((await tasks()).items, []);
assert.equal(taskChanges, 3);

const rootTask = { ...task, parent_task_id: undefined };
const requests: Record<string, unknown>[] = [];
const stoppable = structuredTasks("target");
const stopNative = structuredNative(async request => { requests.push(request); return {}; }, () => "default", undefined, undefined, stoppable);
const sessionTasks = () => stopNative.read({ kind: "tasks", limit: 10 });
stoppable.observe({ ...taskFrame, tasks: [rootTask,
  { ...rootTask, task_id: "nested", parent_task_id: "parent" },
  { ...rootTask, task_id: "ambient", ambient: true },
  { ...rootTask, task_id: "agent", task_type: "local_agent" },
  { ...rootTask, task_id: "no-run", run_id: undefined },
] });
const stopPage = await sessionTasks();
const offers = stopPage.items.filter(row => row.actions.length);
assert.equal(offers.length, 1, "only the top-level, non-ambient, exact Bash run offers Stop");
assert.deepEqual(offers[0]?.actions, [{ action: "task-stop", availability: "enabled" }]);
assert.doesNotMatch(JSON.stringify(stopPage), /private-native|private-parent|private\/task-output/);
const stopRequest = { action: "task-stop" as const, kind: "tasks" as const, key: "action-key", resourceId: offers[0]!.id, args: {} };
await assert.rejects(stopNative.act!({ ...stopRequest, resourceId: rootTask.task_id }, () => {}), /no longer available/);
assert.deepEqual(requests, []);
let outcome: unknown;
const runningStop = stopNative.act!(stopRequest, result => { outcome = result; });
assert.deepEqual(requests, [{ subtype: "stop_task", task_id: rootTask.task_id }]);
const terminal = { type: "system", subtype: "task_notification", session_id: "target", task_id: rootTask.task_id,
  run_id: rootTask.run_id, status: "stopped" };
await Promise.resolve();
assert.equal(outcome, undefined, "the native ack alone is not proof");
for (const frame of [{ ...terminal, session_id: "other" }, { ...terminal, run_id: "older" }, { ...terminal, parent_tool_use_id: "subagent" }])
  stoppable.observe(frame);
assert.equal(outcome, undefined);
stoppable.observe(terminal);
assert.deepEqual(await runningStop, { status: "applying" });
assert.deepEqual(outcome, { status: "applied" });
assert.equal((await sessionTasks()).items.some(row => row.id === stopRequest.resourceId), false);
await assert.rejects(stopNative.act!(stopRequest, () => {}), /no longer available/);
assert.equal(requests.length, 1);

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

const witnessedInput = { ...message(hidden), type: "user", parent_tool_use_id: null, parent_agent_id: null,
  message: { role: "user", content: [{ type: "text", text: hidden }] } };
const savedInputs = new Set([messageId]);
const opaqueSessionId = "opaque-current-session";
const projectPoint = (raw: unknown) => claudeCheckpointRow(raw, sessionId, savedInputs, opaqueSessionId, (uuid) => {
  assert.equal(uuid, messageId);
  return "opaque-conversation-point";
});
const point = projectPoint(witnessedInput);
assert.ok(point);
assert.deepEqual(point, { id: "opaque-conversation-point", title: "Conversation point", scope: "session", actions: [],
  checkpointType: "conversation", sessionId: opaqueSessionId });
checkRows("checkpoints", [point]);
assert.equal(projectPoint({ ...witnessedInput, uuid: sessionId }), undefined);
assert.throws(() => projectPoint({ ...witnessedInput, session_id: messageId }), /expected session/);
assert.throws(() => projectPoint({ ...witnessedInput, parent_agent_id: "subagent" }), /invalid conversation point/);
assert.throws(() => projectPoint({ ...witnessedInput, parent_tool_use_id: "tool-use" }), /invalid conversation point/);
assert.throws(() => projectPoint(message(hidden)), /invalid conversation point/);

if (process.platform === "linux") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "claude-history-custody-")));
  try {
    const cwd = join(root, "exact"), otherCwd = join(root, "other"), profile = join(root, "profile");
    await mkdir(profile);
    const env = { CLAUDE_CONFIG_DIR: profile };
    const empty = claudeLocalStore(cwd, env);
    assert.ok(empty);
    await mkdir(empty.project, { recursive: true, mode: 0o700 });
    await mkdir(cwd);
    const store = claudeLocalStore(cwd, env);
    assert.ok(store);
    const path = join(store.project, `${sessionId}.jsonl`);
    const nativeMessage = (folder: string, id = sessionId) => JSON.stringify({ type: "user", cwd: folder, sessionId: id });
    const clean = `${nativeMessage(cwd)}\n`;
    await writeFile(path, clean);
    const snapshot = await claudeRecordSnapshot(store, cwd, sessionId);
    assert.equal(snapshot?.bytes.toString(), clean);
    assert.equal(snapshot?.revision, await claudeRecordRevision(store, cwd, sessionId));
    assert.ok(snapshot);
    const base = { name: "saved", space: "proof", lifecycleUid: "a".repeat(32), cwd } as LaunchOpts;
    const fork = (revision: string, extra?: Partial<LaunchOpts>) => retainClaudePickerFork({ ...base, resume: sessionId,
      resumeSource: { cwd, store: store.identity, revision }, ...extra }, env, "unused");
    const saved = fork(snapshot.revision);
    const destinationId = basename(saved.path, ".jsonl");
    assert.notEqual(destinationId, sessionId);
    assert.equal(await readFile(saved.path, "utf8"), `${nativeMessage(cwd, destinationId)}\n`);
    assert.equal(await readFile(path, "utf8"), clean);
    assert.equal(reopenClaudePickerFork({ ...base, resume: saved.ref }, env), saved.path);
    await mkdir(otherCwd);
    const otherStore = claudeLocalStore(otherCwd, env);
    assert.ok(otherStore);
    assert.equal(otherStore.identity, store.identity);
    await mkdir(otherStore.project, { mode: 0o700 });
    await writeFile(join(otherStore.project, `${sessionId}.jsonl`), `${nativeMessage(otherCwd)}\n`);
    const otherRevision = await claudeRecordRevision(otherStore, otherCwd, sessionId);
    assert.ok(otherRevision);
    assert.throws(() => fork(otherRevision, { cwd: otherCwd }), /approved saved-session fork/, "approved source directory must match the launch directory");
    const meta = `{ "nested": {"sessionId":"${sessionId}"}, "\\u0073essionId" : "${sessionId}", "largeNumber":9007199254740993, "text":"日本語" }\n`;
    const metadataSource = `${clean}${meta}`;
    await writeFile(path, metadataSource);
    const metadataRevision = await claudeRecordRevision(store, cwd, sessionId);
    assert.ok(metadataRevision);
    const preserved = fork(metadataRevision);
    const preservedId = basename(preserved.path, ".jsonl");
    assert.equal(await readFile(preserved.path, "utf8"), `${nativeMessage(cwd, preservedId)}\n${meta.replace(` : "${sessionId}"`, ` : "${preservedId}"`)}`);
    assert.equal(await readFile(path, "utf8"), metadataSource);
    const names = await readdir(store.project);

    const padding = JSON.stringify({ type: "metadata", text: "x".repeat(64 * 1024) });
    for (const foreign of [nativeMessage(otherCwd), nativeMessage(cwd, messageId)]) {
      await writeFile(path, `${clean}${padding}\n${foreign}\n`);
      const revision = await claudeRecordRevision(store, cwd, sessionId);
      assert.ok(revision);
      assert.throws(() => fork(revision), /approved saved-session fork/);
      assert.equal(await claudeRecordSnapshot(store, cwd, sessionId), undefined);
    }
    await writeFile(path, clean.trimEnd());
    assert.equal(await claudeRecordSnapshot(store, cwd, sessionId), undefined);
    await writeFile(path, `${clean}${padding}`);
    const incomplete = await claudeRecordRevision(store, cwd, sessionId);
    assert.ok(incomplete);
    assert.throws(() => fork(incomplete), /approved saved-session fork/);
    assert.deepEqual(await readdir(store.project), names, "an interrupted copy publishes neither a conversation nor a marker");

    const largeFirst = JSON.stringify({ type: "user", cwd, sessionId, message: { content: "あ".repeat(180_000) } });
    await writeFile(path, `${largeFirst}\n`);
    const listed = await projectClaudeSavedSessions(cwd, store, [{ sessionId, cwd, lastModified: 1 }]);
    assert.equal(listed.length, 1, "a multibyte first message after the former 64 KiB boundary is visible");
    assert.equal(listed[0]?.revision, await claudeRecordRevision(store, cwd, sessionId));
    await assertListingSurvivesTruncation(store, cwd, sessionId, path, clean, `${nativeMessage(cwd, messageId)}\n`);

    await writeFile(path, `${clean}${"x".repeat(64 * 1024 * 1024 + 1)}\n`);
    assert.equal(await claudeRecordSnapshot(store, cwd, sessionId), undefined);
    const oversized = await claudeRecordRevision(store, cwd, sessionId);
    assert.ok(oversized);
    assert.throws(() => fork(oversized), /67108865 bytes.*per-record copy limit.*64 MiB/);
    assert.deepEqual(await readdir(store.project), names);

    const active = newClaudeCopyTemp(`cfr1_${"A".repeat(24)}`);
    const abandoned = active.replace(/-\d+-cfr1_/, "-0-cfr1_");
    assert.notEqual(active, abandoned);
    const legacy = `.cotal-cfr1_${"B".repeat(24)}.json.tmp`;
    const recent = `.cotal-cfr1_${"C".repeat(24)}.json.tmp`;
    const foreign = active.replace(/^(\.cotal-copy-)([a-f0-9])/, (_, prefix: string, first: string) => prefix + (first === "a" ? "b" : "a"));
    const agedForeign = foreign.replace(`cfr1_${"A".repeat(24)}`, `cfr1_${"D".repeat(24)}`);
    for (const name of [active, abandoned, legacy, recent, foreign, agedForeign]) await writeFile(join(store.project, name), "partial", { mode: 0o600 });
    await utimes(join(store.project, legacy), 0, 0);
    await utimes(join(store.project, agedForeign), 0, 0);
    await writeFile(path, clean);
    assert.throws(() => fork(snapshot.revision), /approved saved-session fork/);
    const swept = await readdir(store.project);
    assert(!swept.includes(abandoned) && !swept.includes(legacy), "the next fork removes abandoned copy files");
    assert(swept.includes(active) && swept.includes(recent), "the sweep leaves active and recent legacy work alone");
    assert(swept.includes(foreign) && !swept.includes(agedForeign), "a copy on another boot has an hour of grace");
    const alias = join(root, "alias");
    await link(path, alias);
    assert.equal(await claudeRecordSnapshot(store, cwd, sessionId), undefined);
    assert.equal(await claudeRecordRevision(store, cwd, sessionId), undefined);
    await rm(path);
    await symlink(alias, path);
    assert.equal(await claudeRecordSnapshot(store, cwd, sessionId), undefined);
    assert.equal(await claudeRecordRevision(store, cwd, sessionId), undefined);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}
console.log(`structured-native.smoke: 8 groups passed (catalog, paging and privacy, settings, refusal, policy, extensions, live task projection, history projection); Linux snapshot custody ${process.platform === "linux" ? "passed" : "skipped"}`);
emitSentinel({ passed: counted.cells(), failed: 0 });

async function assertListingSurvivesTruncation(store: NonNullable<ReturnType<typeof claudeLocalStore>>, cwd: string, id: string,
  path: string, body: string, stableBody: string): Promise<void> {
  const stable = join(store.project, `${messageId}.jsonl`);
  await writeFile(path, body);
  await writeFile(stable, stableBody);
  const file = await open(path, "r");
  const prototype = Object.getPrototypeOf(file) as { read: FileHandle["read"] };
  await file.close();
  const inode = (await stat(path, { bigint: true })).ino;
  const read = prototype.read;
  let shortened = false;
  // Truncate only the candidate's open file, after the catalog has pinned its size and before its read.
  prototype.read = (async function (this: FileHandle, ...args: unknown[]) {
    if (!shortened && (await this.stat({ bigint: true })).ino === inode) {
      shortened = true;
      await truncate(path, 0);
    }
    return Reflect.apply(read, this, args);
  }) as FileHandle["read"];
  try {
    const listed = await projectClaudeSavedSessions(cwd, store, [id, messageId].map(sessionId => ({ sessionId, cwd, lastModified: 1 })));
    assert.ok(shortened);
    assert.deepEqual(listed.map(row => row.id), [messageId], "a shortened transcript does not hide another saved chat");
  } finally {
    prototype.read = read;
    await rm(stable);
  }
}
