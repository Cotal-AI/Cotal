/** Exercise the installed command-hook process and its native lifecycle socket without classic.*. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = mkdtempSync(join(tmpdir(), "cotal-native-binding-live-"));
const tempNames = process.platform === "win32" ? ["TMPDIR", "TEMP", "TMP"] : ["TMPDIR"];
const original = tempNames.map((name) => [name, process.env[name]] as const);
for (const name of tempNames) process.env[name] = root;
const { openWakeFeed } = await import("../src/wake-feed.js");
const { bindPersonalSession, readPersonalBinding } = await import("../src/native-binding.js");
const feed = await openWakeFeed(process.pid);
const events: Record<string, unknown>[] = [];
feed.onNative(async (event) => { events.push(event); });
const a = randomUUID(), b = randomUUID();
const event = (session: string, hook_event_name: string) => ({
  hook_event_name, session_id: session, transcript_path: join(root, `${session}.jsonl`),
  prompt: "PRIVATE_PROMPT", tool_input: { secret: "PRIVATE_INPUT" }, tool_response: "PRIVATE_RESPONSE",
});
const hook = (value: unknown, pluginRoot?: string, claudePid = process.pid) => new Promise<string>((resolveHook, reject) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key !== "CLAUDE_PLUGIN_DATA"));
  if (pluginRoot) env.CLAUDE_PID = String(claudePid);
  if (pluginRoot) env.CLAUDE_PLUGIN_ROOT = pluginRoot;
  else delete env.CLAUDE_PLUGIN_ROOT;
  const child = spawn(process.execPath, [resolve(import.meta.dirname, "../dist/hook.cjs")], { env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (piece: Buffer) => { stdout += piece.toString(); });
  child.stderr.on("data", (piece: Buffer) => { stderr += piece.toString(); });
  child.on("error", reject);
  child.on("close", (code) => {
    try { assert.equal(code, 0); if (!pluginRoot) assert.equal(stdout, ""); assert.equal(stderr, ""); resolveHook(stdout); }
    catch (error) { reject(error); }
  });
  child.stdin.end(JSON.stringify(value));
});
async function checkUpdateNotice() {
  const pluginRoot = join(root, "installed");
  mkdirSync(join(pluginRoot, ".claude-plugin"), { recursive: true });
  const install = (version: string) => writeFileSync(join(pluginRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ version }));
  const before = randomUUID(), cleared = randomUUID();
  const start = (session: string, source: string, pid?: number) => hook({ ...event(session, "SessionStart"), source }, pluginRoot, pid);
  const prompt = (session: string, pid?: number) => hook(event(session, "UserPromptSubmit"), pluginRoot, pid);
  const end = (session: string, reason: string, pid?: number) => hook({ ...event(session, "SessionEnd"), reason }, pluginRoot, pid);
  install("0.191.0+123456789abc");
  assert.equal(await start(before, "startup"), "");
  const killedId = randomUUID();
  await withNoticeHost(async (pid) => {
    await start(killedId, "startup", pid);
    assert.equal(await prompt(killedId, pid), "");
  });
  install("0.191.0+abcdef123456");
  assert.equal(await prompt(before), "");
  install("0.190.0+abcdef123456");
  assert.equal(await prompt(before), "");
  install("0.192.0+abcdef123456");
  assert.equal(await prompt(before, 0x7fffffff), "");

  const updates = join(root, `cotal-claude-updates-${process.getuid?.() ?? "local"}`);
  const stale = readdirSync(updates);
  assert.equal(stale.length, 2);
  await withNoticeHost(async (pid) => {
    assert.equal(await start(killedId, "resume", pid), "");
    assert.equal(await prompt(killedId, pid), "");
    await end(killedId, "prompt_input_exit", pid);
  });
  assert.deepEqual(readdirSync(updates), stale);

  await end(before, "clear");
  await start(cleared, "clear");
  await start(cleared, "compact");
  assert.equal(await hook({ ...event(cleared, "UserPromptSubmit"), agent_id: "child" }, pluginRoot), "");
  assert.equal(await prompt(cleared, 0), "");
  const outputs = await Promise.all([prompt(cleared), prompt(cleared)]);
  const notices = outputs.filter(Boolean);
  assert.equal(notices.length, 1);
  const text = "This conversation is running Cotal plugin 0.191.0. Restart this conversation to load the installed version 0.192.0.";
  assert.deepEqual(JSON.parse(notices[0]!), { systemMessage: text, hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text } });
  install("0.193.0+abcdef123456");
  assert.equal(await prompt(cleared), "");
  await end(cleared, "resume");
  await start(before, "resume");
  assert.equal(await prompt(before), "");
  await end(before, "prompt_input_exit");
  assert.equal(readdirSync(updates).length, 1);
  console.log("  ✓ the installed command hook preserves its baseline in one host and starts fresh in a different host");

  install("0.193.0");
  assert.equal(await start(before, "startup"), "");
  install("0.194.0");
  assert.equal(JSON.parse(await prompt(before)).systemMessage,
    "This conversation is running Cotal plugin 0.193.0. Restart this conversation to load the installed version 0.194.0.");
  console.log("  ✓ the command hook recognizes version stamps from the Git marketplace");
}

/** Use a separate live host PID without sending SessionEnd on teardown. */
async function withNoticeHost(run: (pid: number) => Promise<void>): Promise<void> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const closed = once(child, "close");
  try {
    await once(child, "spawn");
    assert(child.pid);
    await run(child.pid);
  } finally {
    child.kill("SIGKILL");
    await closed;
  }
}
try {
  await hook(event(a, "SessionStart"));
  await hook(event(b, "SessionStart"));
  const state = join(root, `cotal-claude-native-${process.getuid?.() ?? "local"}`);
  assert.equal(readPersonalBinding(a).session_id, a);
  assert.equal(readPersonalBinding(b).session_id, b);
  if (process.platform !== "win32") assert.equal(lstatSync(join(state, `${a}.json`)).mode & 0o077, 0);
  assert(!readFileSync(join(state, `${a}.json`), "utf8").includes("PRIVATE_"));
  console.log("  ✓ real command hooks capture separate private session metadata without prompt/tool content");
  await bindPersonalSession(readPersonalBinding(a), process.pid);
  await hook(event(a, "UserPromptSubmit"));
  await hook(event(a, "PreToolUse"));
  await hook(event(a, "Notification"));
  await hook(event(a, "Stop"));
  await hook(event(a, "StopFailure"));
  assert.deepEqual(events.map((row) => row.hook_event_name), ["SessionStart", "UserPromptSubmit", "PreToolUse", "Notification", "Stop", "StopFailure"]);
  assert(events.every((row) => row.session_id === a));
  assert(!JSON.stringify(events).includes("PRIVATE_"));
  console.log("  ✓ the actual command-hook executable forwards lifecycle to the explicitly bound native host");
  await hook(event(b, "Stop"));
  await hook({ ...event(a, "Stop"), agent_id: "child" });
  await hook({ ...event(a, "Stop"), transcript_path: join(root, "wrong.jsonl") });
  assert.equal(events.length, 6);
  assert.equal(readPersonalBinding(a).hook_event_name, "StopFailure");
  console.log("  ✓ an unbound sibling, a subagent and a mismatched transcript cannot drive the connection");
  const digest = createHash("sha256").update("PRIVATE_ANSWER").digest("hex");
  await hook({ ...event(a, "Stop"), prompt_id: "prompt-1", last_assistant_message: "  PRIVATE_ANSWER\n" });
  assert.deepEqual([events.at(-1)?.prompt_id, events.at(-1)?.last_assistant_sha256], ["prompt-1", digest]);
  assert(!JSON.stringify(events).includes("PRIVATE_"));
  const kept = readFileSync(join(state, `${a}.json`), "utf8");
  assert(!kept.includes(digest) && !kept.includes("prompt-1") && !kept.includes("PRIVATE_"));
  await hook({ ...event(a, "Stop"), prompt_id: "not an id", last_assistant_message: "PRIVATE_ANSWER" });
  await hook({ ...event(a, "Stop"), prompt_id: "prompt-2", last_assistant_message: "  " });
  await hook({ ...event(a, "UserPromptSubmit"), prompt_id: "prompt-3", last_assistant_message: "PRIVATE_ANSWER" });
  assert.equal(events.length, 10);
  assert(events.slice(-3).every((row) => row.prompt_id === undefined && row.last_assistant_sha256 === undefined));
  console.log("  ✓ a turn end forwards its prompt id and a digest of its answer, keeps neither, and no other event carries them");
  await hook(event(a, "SessionEnd"));
  assert.equal(events.at(-1)?.hook_event_name, "SessionEnd");
  assert(!existsSync(join(state, `${a}.json`)) && !existsSync(join(state, `${a}.json.host`)));
  assert.equal(readPersonalBinding(b).session_id, b);
  console.log("  ✓ native session end clears only its metadata after confirmed lifecycle handoff");

  await checkUpdateNotice();
} finally {
  feed.close();
  for (const [name, value] of original) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
}
console.log("NATIVE BINDING LIVE TESTS PASSED");
