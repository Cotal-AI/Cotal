/*
 * The command socket's one parser (`parseModFrame`) accepts every valid hello and answer and refuses
 * each malformed frame, one cell per rule. Every refused frame differs from an accepted one by the
 * one rule its cell names, so a refusal for some other reason cannot pass for it.
 *
 * Run: pnpm smoke:claude-command-frames
 * Graded: node scripts/mutation-proof.mjs --config extensions/connector-claude-code/smoke/mutations/command-frames.json
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SKILL_VIEW_FORMAT } from "@cotal-ai/core/agent-selection";
import { createSuite } from "@cotal-ai/smoke-kit";
import type { CommandFeed } from "../src/command-feed.js";
import { MAX_LINE_BYTES, parseModFrame } from "../src/command-frames.js";
import { terminalSkills } from "../src/terminal-skills.js";

const { check, finish } = createSuite();
const ID = "abcdefghijklmnopqrstuvwxyz";
const ID2 = "234567abcdefghijklmnopqrst";

let accepted = 0;
let refused = 0;
const line = (frame: unknown) => (typeof frame === "string" ? frame : JSON.stringify(frame));

/** The parser returns the frame it was given, unchanged. */
function accepts(name: string, frame: unknown): void {
  accepted++;
  try {
    const parsed = parseModFrame(line(frame));
    check(`accepts ${name}`, typeof frame === "string" || isDeepStrictEqual(parsed, frame), parsed);
  } catch (e) {
    check(`accepts ${name}`, false, (e as Error).message);
  }
}

/** The parser's own refusal, not an error some other code threw on the way. */
function refuses(name: string, frame: unknown): void {
  refused++;
  try {
    parseModFrame(line(frame));
    check(`refuses ${name}`, false, "it parsed");
  } catch (e) {
    check(`refuses ${name}`, (e as Error).message.startsWith("not a command mod frame: "), (e as Error).message);
  }
}

/** A list answer of exactly `bytes` UTF-8 bytes, every command in it valid. */
function listOfBytes(bytes: number): string {
  const full = { name: "c", description: "x".repeat(2048) };
  const per = Buffer.byteLength(JSON.stringify(full)) + 1;
  const overhead = Buffer.byteLength(JSON.stringify({ id: ID, op: "list", commands: [{ name: "c", description: "" }] }));
  const count = Math.floor((bytes - overhead) / per);
  const rest = bytes - overhead - count * per;
  const text = JSON.stringify({ id: ID, op: "list", commands: [...Array(count).fill(full), { name: "c", description: "x".repeat(rest) }] });
  if (Buffer.byteLength(text) !== bytes) throw new Error(`built ${Buffer.byteLength(text)} bytes, not ${bytes}`);
  return text;
}

const hello = { op: "hello", mod: "0.175.3", claude: "2.1.330" };
const started = { id: ID, op: "run", outcome: "started" };
const refusedRun = { id: ID, op: "run", outcome: "refused", reason: "opens a panel" };
const list = { id: ID, op: "list", commands: [{ name: "deploy", description: "Ship it", argumentHint: "<env>" }] };
const command = (fields: Record<string, unknown>) => ({ id: ID, op: "list", commands: [{ name: "deploy", ...fields }] });

console.log("accepted frames");
accepts("a hello", hello);
accepts("a hello from a prerelease Claude Code", { ...hello, claude: "2.1.331-rc.1+build.7" });
accepts("a hello whose versions are 64 characters", { op: "hello", mod: "1".repeat(64), claude: "2".repeat(64) });
accepts("a list answer with no commands", { id: ID2, op: "list", commands: [] });
accepts("a list answer with a description and an argument hint", list);
accepts("a list answer of 2048 commands", { id: ID, op: "list", commands: Array.from({ length: 2048 }, (_, i) => ({ name: `c${i}` })) });
accepts("a name of 128 characters", command({ name: "n".repeat(128) }));
accepts("a description and an argument hint of 4096 characters", command({ description: "d".repeat(4096), argumentHint: "a".repeat(4096) }));
accepts("a description of 4096 characters outside the BMP", command({ description: "😀".repeat(4096) }));
accepts("an empty description", command({ description: "" }));
accepts("a run started answer", started);
accepts("a run refused answer", refusedRun);
accepts("a run not-found answer", { id: ID, op: "run", outcome: "not-found", reason: "no command named nope" });
accepts("a started run with what the command printed", { ...started, output: "Context: 24k of 200k tokens" });
accepts("a started run whose output is at the bound", { ...started, output: "x".repeat(65536) });
accepts("a reason of 2000 characters", { ...refusedRun, reason: "r".repeat(2000) });
accepts("an interrupt answer", { id: ID, op: "interrupt", outcome: "interrupted" });
accepts("an interrupt answer with a reason", { id: ID, op: "interrupt", outcome: "interrupted", reason: "a tool is still running" });
accepts("an idle interrupt answer", { id: ID, op: "interrupt", outcome: "idle" });
accepts("an error answer", { id: ID, op: "error", reason: "the mod could not list commands" });
accepts("a prompt submitted answer", { id: ID, op: "prompt", outcome: "submitted" });
accepts("a prompt refused answer", { id: ID, op: "prompt", outcome: "refused", reason: "a Stop stands" });
accepts("a wake submitted answer", { id: ID, op: "wake", outcome: "submitted" });
accepts("a wake refused answer", { id: ID, op: "wake", outcome: "refused", reason: "the session stopped" });
accepts("a steer queued answer", { id: ID, op: "steer", outcome: "queued" });
accepts("a steer refused answer", { id: ID, op: "steer", outcome: "refused", reason: "no turn is running" });
accepts("a settle appended answer, naming the row Claude Code stored", { id: ID, op: "settle", outcome: "appended", row: "0f9a3c2e-5b7d-4e1a-9c3b-2d4e6f8a1b3c" });
accepts("a settle dropped answer", { id: ID, op: "settle", outcome: "dropped" });
accepts("a settle answer for a steer the mod does not hold", { id: ID, op: "settle", outcome: "unknown" });
accepts("a usage answer with tokens and dollars", { id: ID, op: "usage", window: 200000, tokens: 1234, usd: 0.5 });
accepts("a usage answer with the window alone", { id: ID, op: "usage", window: 200000 });
accepts("a model answer with an effort", { id: ID, op: "model", model: "opus", effort: "low" });
accepts("a model answer with no effort and a 256-character id", { id: ID, op: "model", model: "m".repeat(256) });
const SESSION = "0f8fad5b-d9cb-469f-a165-70867728950e";
accepts("an idle state answer", { id: ID, op: "state", running: false, turns: 0, session: SESSION });
accepts("a running state answer", { id: ID, op: "state", running: true, turns: 12, session: SESSION });
const policy = { id: ID, op: "policy", session: SESSION, effective: { autoMemoryEnabled: false, autoUpdatesChannel: "stable" },
  rules: [{ behavior: "deny", rule: "Read(./x)", source: "userSettings" }], hooks: [{ event: "PreCompact", source: "localSettings" }] };
accepts("a policy answer", policy);
accepts("an empty policy answer", { id: ID, op: "policy", session: SESSION, effective: {}, rules: [], hooks: [] });
accepts("a renamable policy answer", { ...policy, renamable: true });
accepts("a rename started answer", { id: ID, op: "rename", outcome: "started", session: SESSION });
accepts("a rename refused answer", { id: ID, op: "rename", outcome: "refused", reason: "a turn is running" });
accepts("a checkpoints answer", { id: ID, op: "checkpoints", points: [{ index: 2, digest: "0a1b2c3d" }] });
accepts("a rewind preview answer", { id: ID, op: "rewind", outcome: "restorable" });
accepts("a rewind refused answer", { id: ID, op: "rewind", outcome: "refused", reason: "a turn is running" });
accepts("a policy answer with the engine's mode, servers and plugins", { ...policy, mode: "plan",
  servers: [{ name: "cotal", scope: "dynamic", state: "connected" }], plugins: [{ name: "cotal-skills", scope: "user", state: "failed" }] });
accepts("a line of exactly 1 MiB", listOfBytes(MAX_LINE_BYTES));

console.log("refused frames");
refuses("a line that is not JSON", "{op:hello}");
refuses("a JSON array", "[]");
refuses("a JSON string", '"hello"');
refuses("JSON null", "null");
refuses("a frame with no op", { mod: hello.mod, claude: hello.claude });
refuses("an op the mod does not send", { op: "ready" });
refuses("an op that names an Object prototype member", { ...hello, op: "toString" });
refuses("a line one byte over 1 MiB", listOfBytes(MAX_LINE_BYTES + 1));
refuses("a hello with an unknown field", { ...hello, session: "s1" });
refuses("a hello with no mod", { op: "hello", claude: hello.claude });
refuses("a hello whose mod has a space", { ...hello, mod: "0.175 3" });
refuses("a hello whose claude version is 65 characters", { ...hello, claude: "2".repeat(65) });
refuses("a hello whose claude version is a number", { ...hello, claude: 2 });
refuses("an answer with no id", { op: "run", outcome: "started" });
refuses("an id of 25 characters", { ...started, id: ID.slice(1) });
refuses("an id with an uppercase letter", { ...started, id: `A${ID.slice(1)}` });
refuses("an id with a digit outside base32", { ...started, id: `1${ID.slice(1)}` });
refuses("an answer with an unknown field", { ...list, source: "user" });
refuses("a list whose commands is an object", { id: ID, op: "list", commands: { name: "deploy" } });
refuses("a list answer of 2049 commands", { id: ID, op: "list", commands: Array.from({ length: 2049 }, (_, i) => ({ name: `c${i}` })) });
refuses("a command that is a string", { id: ID, op: "list", commands: ["deploy"] });
refuses("a command that is null", { id: ID, op: "list", commands: [null] });
refuses("a command with an unknown field", command({ source: "user" }));
refuses("a command with no name", { id: ID, op: "list", commands: [{ description: "Ship it" }] });
refuses("an empty name", command({ name: "" }));
refuses("a name of 129 characters", command({ name: "n".repeat(129) }));
refuses("a name with whitespace", command({ name: "de ploy" }));
refuses("a description of 4097 characters", command({ description: "d".repeat(4097) }));
refuses("an argument hint of 4097 characters", command({ argumentHint: "a".repeat(4097) }));
refuses("a description that is not a string", command({ description: 7 }));
refuses("a run started answer with a reason", { ...started, reason: "extra" });
refuses("a run refused answer with no reason", { id: ID, op: "run", outcome: "refused" });
refuses("a started run whose output is empty", { ...started, output: "" });
refuses("a started run whose output is not text", { ...started, output: 7 });
refuses("a started run whose output is over the bound", { ...started, output: "x".repeat(65537) });
refuses("a refused run that carries an output", { ...refusedRun, output: "text" });
refuses("a run answer with an unknown outcome", { ...refusedRun, outcome: "unknown" });
refuses("an empty reason", { ...refusedRun, reason: "" });
refuses("a reason of 2001 characters", { ...refusedRun, reason: "r".repeat(2001) });
refuses("an interrupt answer with a run outcome", { id: ID, op: "interrupt", outcome: "started" });
refuses("an interrupt answer with an empty reason", { id: ID, op: "interrupt", outcome: "interrupted", reason: "" });
refuses("an error answer with no reason", { id: ID, op: "error" });
refuses("a prompt submitted answer with a reason", { id: ID, op: "prompt", outcome: "submitted", reason: "extra" });
refuses("a prompt refused answer with no reason", { id: ID, op: "prompt", outcome: "refused" });
refuses("a prompt answer with a run outcome", { id: ID, op: "prompt", outcome: "started" });
refuses("a wake submitted answer with a reason", { id: ID, op: "wake", outcome: "submitted", reason: "extra" });
refuses("a steer queued answer with a reason", { id: ID, op: "steer", outcome: "queued", reason: "extra" });
refuses("a steer refused answer with no reason", { id: ID, op: "steer", outcome: "refused" });
refuses("a steer answer with a prompt outcome", { id: ID, op: "steer", outcome: "submitted" });
refuses("a settle answer with a steer outcome", { id: ID, op: "settle", outcome: "queued" });
refuses("a settle answer with a reason", { id: ID, op: "settle", outcome: "dropped", reason: "extra" });
refuses("a settle answer with no outcome", { id: ID, op: "settle" });
refuses("a settle appended answer with no row", { id: ID, op: "settle", outcome: "appended" });
refuses("a settle appended answer whose row has a '#', which the words' message id appends", { id: ID, op: "settle", outcome: "appended", row: "a#0" });
refuses("a settle appended answer whose row is too long for the words' message id", { id: ID, op: "settle", outcome: "appended", row: "r".repeat(127) });
refuses("a settle dropped answer with a row", { id: ID, op: "settle", outcome: "dropped", row: "0f9a3c2e-5b7d-4e1a-9c3b-2d4e6f8a1b3c" });
refuses("a usage answer with no window", { id: ID, op: "usage", tokens: 1 });
refuses("a usage answer whose tokens are not whole", { id: ID, op: "usage", window: 200000, tokens: 1.5 });
refuses("a usage answer with negative dollars", { id: ID, op: "usage", window: 200000, usd: -1 });
refuses("a usage answer with an unknown field", { id: ID, op: "usage", window: 200000, percent: 3 });
refuses("a model answer with no model", { id: ID, op: "model", effort: "low" });
refuses("a model answer whose model has whitespace", { id: ID, op: "model", model: "op us" });
refuses("a model answer whose model is 257 characters", { id: ID, op: "model", model: "m".repeat(257) });
refuses("a model answer whose effort is not a level word", { id: ID, op: "model", model: "opus", effort: "Low" });
refuses("a model answer with an unknown field", { id: ID, op: "model", model: "opus", outcome: "switched" });
refuses("a state answer whose running is not a boolean", { id: ID, op: "state", running: "no", turns: 0, session: SESSION });
refuses("a state answer whose turns are negative", { id: ID, op: "state", running: false, turns: -1, session: SESSION });
refuses("a state answer whose session is not a session id", { id: ID, op: "state", running: false, turns: 0, session: "sdk-session" });
refuses("a state answer with an unknown field", { id: ID, op: "state", running: false, turns: 0, session: SESSION, path: "/x" });
refuses("a policy answer whose rule names a managed source", { ...policy, rules: [{ behavior: "deny", rule: "Read(./x)", source: "policySettings" }] });
refuses("a policy answer whose rule behavior is unknown", { ...policy, rules: [{ behavior: "maybe", rule: "Read(./x)", source: "userSettings" }] });
refuses("a policy answer whose rule carries a field beyond its three", { ...policy, rules: [{ behavior: "deny", rule: "Read(./x)", source: "userSettings", path: "/x" }] });
refuses("a policy answer whose hook event is not an event name", { ...policy, hooks: [{ event: "printf secret", source: "userSettings" }] });
refuses("a policy answer whose hook carries a command", { ...policy, hooks: [{ event: "PreCompact", source: "userSettings", command: "x" }] });
refuses("a policy answer whose preference is an object", { ...policy, effective: { env: { SECRET: "x" } } });
refuses("a policy answer with 513 rules", { ...policy, rules: Array(513).fill(policy.rules[0]) });
refuses("a policy answer with an unknown field", { ...policy, settings: {} });
refuses("a policy answer whose server carries its config", { ...policy, servers: [{ name: "x", scope: "user", state: "connected", config: {} }] });
refuses("a policy answer whose server state is unknown", { ...policy, servers: [{ name: "x", scope: "user", state: "pending-ish" }] });
refuses("a policy answer whose plugin name is a path", { ...policy, plugins: [{ name: "/home/me/plugin", scope: "user", state: "enabled" }] });
refuses("a policy answer whose mode has a space", { ...policy, mode: "accept edits" });
refuses("a checkpoints answer whose point carries the prompt", { id: ID, op: "checkpoints", points: [{ index: 2, digest: "0a1b2c3d", text: "hi" }] });
refuses("a checkpoints answer whose first point is the first row", { id: ID, op: "checkpoints", points: [{ index: 0, digest: "0a1b2c3d" }] });
refuses("a rewind answer with an unknown outcome", { id: ID, op: "rewind", outcome: "rewound" });
refuses("a policy answer whose rewind is not true", { ...policy, rewind: "yes" });
refuses("a policy answer with no session", { id: ID, op: "policy", effective: {}, rules: [], hooks: [] });
refuses("a rename started answer whose session is not a session id", { id: ID, op: "rename", outcome: "started", session: "sdk-session" });
refuses("a rename answer carrying the title back", { id: ID, op: "rename", outcome: "started", session: SESSION, title: "x" });

const twice = { name: "twice:two", source: "plugin", ambiguous: true };
accepts("a skills answer with a skill of two plugins of one name", { id: ID, op: "skills", skills: [twice] });
refuses("a skills answer whose ambiguous skill names a plugin", { id: ID, op: "skills", skills: [{ ...twice, plugin: "twice" }] });

check("ran 46 accepted and 89 refused frames", accepted === 46 && refused === 89, { accepted, refused });
console.log(`command-frames.smoke: ${accepted} accepted, ${refused} refused`);

/** An agent whose list just got the skill "beta", and what it reports after Claude Code answered the reloads. */
async function reported(before: (dir: string) => void, reload: () => object) {
  const root = mkdtempSync(join(tmpdir(), "cotal-terminal-skills-"));
  const dir = join(root, "seat"), path = join(root, "store", "beta");
  mkdirSync(join(dir, "plugins"), { recursive: true });
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "SKILL.md"), "---\nname: beta\ndescription: Beta\n---\n");
  const beta = { package: "pkg-b", version: "1.0.0", checksum: "b", name: "beta", description: "Beta", path };
  writeFileSync(join(dir, "view.json"), JSON.stringify({ format: SKILL_VIEW_FORMAT, revision: 1, store: join(root, "store"), skills: [beta] }));
  before(dir);
  const feed = {
    claudeVersion: () => "2.1.358", awaiting: () => false,
    async request(ask: { op: string; reload?: true }) {
      if (ask.op === "state") return { id: ID, op: "state", running: false, turns: 0, session: SESSION };
      return { id: ID, ...(ask.reload ? reload() : LISTED) };
    },
  } as unknown as CommandFeed;
  const sync = terminalSkills({ COTAL_SKILLS_DIR: dir, COTAL_SKILLS_REVISION: "0" }, feed, () => true)!;
  await sync.settle();
  const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
  return { root, dir, report };
}
const LISTED = { op: "skills", skills: [{ name: "pkg-b:beta", source: "plugin", plugin: "pkg-b" }] };

// A reload that failed, and whose undoing was not confirmed either, may have left the new skill in
// Claude Code. The agent's own report must not call that skill the person's.
let reloads = 0;
const unsure = await reported(() => {}, () => ({ op: "error", reason: ++reloads === 1 ? "The reload timed out." : "Claude Code is not idle." }));
rmSync(unsure.root, { force: true, recursive: true });
check("a skill left by an unconfirmed reload is not reported as the person's",
  reloads === 2 && unsure.report.state === "failed" && unsure.report.skills.length === 1 && unsure.report.skills[0].name === "beta" && unsure.report.skills[0].from !== "other", unsure.report);

// Windows does not remove a folder that is in use. Here a folder that may not be written stands in for one.
if (process.platform === "win32" || process.getuid?.() === 0) console.log("SKIP  the folder that cannot be removed: Windows and root remove a folder without write permission");
else {
  const held = await reported((dir) => {
    mkdirSync(join(dir, "plugins", "pkg-a"));
    writeFileSync(join(dir, "plugins", "pkg-a", "open"), "");
    chmodSync(join(dir, "plugins", "pkg-a"), 0o500);
  }, () => LISTED);
  const kept = readdirSync(held.dir).filter((name) => name.startsWith(".plugins-")).map((name) => join(held.dir, name, "previous", "pkg-a")).filter((path) => existsSync(path));
  for (const path of kept) chmodSync(path, 0o700);
  rmSync(held.root, { force: true, recursive: true });
  check("a confirmed change stands when the earlier folder cannot be removed",
    kept.length === 1 && held.report.state === "listed" && held.report.applied === 1, { kept: kept.length, ...held.report });
}
finish();
