import nodeAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import Headless from "@xterm/headless";
// Each package's built output, named by path so its mutation fixture's scoped build is what runs.
import { StartupConfirmSequence as CoreSequence, confirmWatch, discardLaunchArtifacts, type Runtime, type StartupBlocker, type StartupReply } from "../../../packages/core/dist/index.js";
import { StartupConfirmSequence as SeatSequence, StartupConfirmGate, ConnectorDiagnosticReader } from "../../../packages/seat/dist/index.js";
import { claudeConnector } from "../../../extensions/connector-claude-code/dist/index.js";
import { LegacyPtyRuntime } from "../src/runtime/pty.js";
import { CustodialPtyRuntime } from "../src/runtime/custodial-pty.js";
import { TmuxRuntime } from "../../../extensions/tmux/src/runtime.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;

// Keep Cotal values only for restoration, never in an environment object that could reach a child.
const cotalOriginal = new Map<string, string>();
for (const key of Object.keys(process.env)) {
  if (key.startsWith("COTAL_") && process.env[key] !== undefined) cotalOriginal.set(key, process.env[key]!);
}
const original = { ...process.env };
for (const key of Object.keys(original)) if (key.startsWith("COTAL_")) delete original[key];
assert.ok(!Object.keys(original).some((key) => key.startsWith("COTAL_")), "restoration environment objects exclude parent Cotal material");
const tmuxSession = `trust-${process.pid}`;
let ownsTmuxSession = false;
const root = mkdtempSync(join(tmpdir(), "cotal-claude-trust-"));
const home = join(root, "home");
const config = join(home, ".claude");
const cwd = join(root, "workspace");
mkdirSync(config, { recursive: true }); mkdirSync(cwd);
const state = join(config, ".claude.json");
// The declared `cotal` server is what the launch's wake channel binds to; without it the launch refuses.
const initial = JSON.stringify({ hasCompletedOnboarding: true, theme: "dark", projects: {}, mcpServers: { cotal: { command: "node" } } });
writeFileSync(state, initial);
for (const key of Object.keys(process.env)) {
  if (/^(?:COTAL_|CLAUDE_|ANTHROPIC_|AWS_|VERTEX_|GOOGLE_|GCLOUD_|CLOUD_ML_)/.test(key)) delete process.env[key];
}
Object.assign(process.env, { HOME: home, CLAUDE_CONFIG_DIR: config,
  ANTHROPIC_AUTH_TOKEN: "startup-test-no-network-key", ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
const opts = { name: "trust-smoke", space: "trust-smoke", servers: "nats://127.0.0.1:1", events: false, workspaceRoot: root,
  launchOptions: { "permission-mode": "default" }, envAllow: ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] };
const fixture = (name: string): string => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8");
const edit = (text: string, find: string, replace: string): string => {
  assert.equal(text.split(find).length, 2, `fixture edit ${JSON.stringify(find)} applies once`);
  return text.replace(find, replace);
};
// Raw Claude Code output captured in a pty before any key: 2.1.232 at 80 columns, 2.1.301 at 120.
// Only the user name in those two trust dialogs' paths is renamed, to one of the same length.
const CLAUDE_TRUST = fixture("claude-2.1.232-trust.bin");
const CLAUDE_TRUST_PATH = /\/[^\x1b\r\n]+/.exec(CLAUDE_TRUST)?.[0]
  ?? assert.fail("captured trust dialog has no workspace path");
const CLAUDE_CHANNELS = fixture("claude-2.1.232-devchannels.bin");
const CLAUDE_TRUST_NO_FIRST = fixture("claude-2.1.301-trust.bin");
// Claude 2.1.301 under a Team org without channelsEnabled: no channel warning, straight to the input
// screen. Raw output with bypassPermissions at 80 columns and the default mode at 120.
const CLAUDE_READY = fixture("claude-2.1.301-ready.bin");
const CLAUDE_READY_DEFAULT = fixture("claude-2.1.301-ready-default.bin");
// The repaint after a Down: the cursor moves from No to Yes.
const CLAUDE_TRUST_NO_FIRST_ON_YES = edit(edit(CLAUDE_TRUST_NO_FIRST,
  "\x1b[2G\x1b[38;5;153m❯\x1b[4GNo,", "\x1b[4GNo,"),
  "\x1b[4GYes,", "\x1b[2G\x1b[38;5;153m❯\x1b[4GYes,");
// Claude 2.1.358 at 120 columns. An untrusted folder under a trusted parent, whose own settings carry a
// permission allow list: the dialog as it first paints, then what a real Down repaints.
const CLAUDE_TRUST_INHERITED = fixture("claude-2.1.358-trust-inherited.bin");
const CLAUDE_TRUST_INHERITED_DOWN = fixture("claude-2.1.358-trust-inherited-down.bin");
// Its dialogs whose Yes trusts more than the folder, for three folders: a linked worktree of an
// untrusted repository, a folder in such a repository that was accepted on its own before, and a
// folder in a repository that is the home folder.
const CLAUDE_TRUST_REPOSITORY = fixture("claude-2.1.358-trust-repository.bin");
const CLAUDE_TRUST_REPOSITORY_INHERITED = fixture("claude-2.1.358-trust-repository-inherited.bin");
const CLAUDE_TRUST_HOME_REPOSITORY = fixture("claude-2.1.358-trust-home-repository.bin");
// The same dialog with the cursor moved to No, and a workspace path that repeats the Yes row.
const TRUST_ON_NO = edit(edit(edit(CLAUDE_TRUST,
  "\x1b[2G\x1b[38;2;177;185;249m❯\x1b[4G", "\x1b[4G"),
  "\x1b[4G\x1b[38;2;153;153;153m2.", "\x1b[2G❯\x1b[4G\x1b[38;2;153;153;153m2."),
  CLAUDE_TRUST_PATH, "/tmp/❯ 1. Yes, I trust this folder");
const CLEAR = "\x1b[2J\x1b[H";
// The every-worktree dialog, from the texts in Claude 2.1.358's program. No launch has drawn it yet.
const CLAUDE_TRUST_WORKTREES = CLEAR + " Trust every worktree listed in this folder, now or later?\r\n\r\n /tmp/projects/app\r\n\r\n ❯ No, exit\r\n   Yes, trust every listed worktree\r\n\r\n enter to confirm · esc to cancel";
// Startup dialogs the launch does not know. None may get a key or end the watch.
const UNKNOWN_DIALOGS: [string, string][] = [
  ["a trust layout nobody recognises", edit(CLAUDE_TRUST_NO_FIRST, "\x1b[22Gfolder", "\x1b[22Gplace")],
  ["the inherited trust layout with an unknown No row", edit(CLAUDE_TRUST_INHERITED, "\x1b[29Gpermissions", "\x1b[29Gplugins")],
  ["the inherited trust layout with an unknown Yes row", edit(CLAUDE_TRUST_INHERITED, "\x1b[22Gfolder", "\x1b[22Gfolder and its repository")],
  ["a login prompt", CLEAR + "Select login method:\r\n\r\n ❯ 1. Claude account with subscription\r\n   2. Anthropic Console account\r\n\r\n Enter to confirm · Esc to cancel"],
  ["the bypass permissions acceptance", CLEAR + " WARNING: Claude Code running in Bypass Permissions mode\r\n\r\n ❯ 1. No, exit\r\n   2. Yes, I accept\r\n\r\n Enter to confirm · Esc to cancel"],
];
// Claude 2.1.311 screens a managed seat stopped on in a fresh profile, as tmux showed them: the
// first-run text style picker, the login choice that follows it, and the Bypass Permissions warning.
const CLAUDE_THEME = CLEAR + " Let's get started.\r\n\r\n Choose the text style that looks best with your terminal\r\n To change this later, run /theme\r\n\r\n     Auto (match terminal)\r\n ❯ ✔ Dark mode\r\n     Light mode\r\n\r\n  Syntax theme: Monokai Extended (ctrl+t to disable)";
const CLAUDE_LOGIN = CLEAR + " Claude Code can be used with your Claude subscription or billed based on API usage through your Console account.\r\n\r\n Select login method:\r\n\r\n ❯ 1. Claude account with subscription · Pro, Max, Team, or Enterprise\r\n   2. Anthropic Console account · API usage billing";
const CLAUDE_BYPASS = CLEAR + "  WARNING: Claude Code running in Bypass Permissions mode\r\n\r\n  In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially dangerous commands.\r\n\r\n  ❯ No, exit\r\n    Yes, I accept\r\n\r\n  Enter to confirm · Esc to cancel";
// Claude 2.1.358 as it first paints its questions about one MCP server that the folder's .mcp.json declares, about three of them, and about
// an extra folder. Captured at 120 and at 80 columns.
const FOLDER_QUESTIONS: [string, string, string, string, string][] = [
  ["the question about one MCP server of the folder", "mcp-one", "❯ Continue without using this MCP server\nenter to confirm · esc to reject", "New MCP server found in this project: alpha", "whether to use an MCP server"],
  ["the question about several MCP servers of the folder", "mcp-several", "Enable selected\nspace to select · esc to reject all", "3 new MCP servers found in this project", "which MCP servers to use"],
  ["the question about an extra folder", "add-dir", "Yes, add it\nenter to confirm · esc to exit", "Adding a new directory:", "the extra folder it was launched with"],
];
// The rows of Claude 2.1.356's one-time question about compaction, as the startup error of a managed seat quoted them.
const CLAUDE_COMPACTION = CLEAR + ["Auto will now compact near 400k tokens instead of 1M. Quality should stay the same for most tasks at lower usage and",
  "cost, especially on long sessions. You can change your model's compaction threshold at any time with /autocompact.", "", "❯ Apply (all models)", "  Apply (Opus 5 only)", "  Keep 500k", "",
  "enter to confirm · esc to close"].join("\r\n");
// Each with the prompt a launch declares for it and words of the reason it must name.
const BLOCKER_SCREENS: [string, string, string, string][] = [
  ["the first-run text style picker", CLAUDE_THEME, "Choose the text style that looks best with your terminal", "first-run setup"],
  ["the login method choice", CLAUDE_LOGIN, "Select login method:", "is not logged in"],
  ["the Bypass Permissions warning", CLAUDE_BYPASS, "WARNING: Claude Code running in Bypass Permissions mode", "accept Bypass Permissions mode"],
  ["the Auto preference", CLEAR + "Make auto mode your default permission mode", "Make auto mode your default permission mode", "make Auto your personal default"],
  ...FOLDER_QUESTIONS.map(([what, name, prompt, , words]): [string, string, string, string] => [`real Claude 2.1.358, ${what}`, fixture(`claude-2.1.358-${name}-120.bin`), prompt, words]),
  ["the question about compaction", CLAUDE_COMPACTION, "❯ Apply (all models)", "how early to compact"],
  ["the real Claude 2.1.358 repository trust dialog", CLAUDE_TRUST_REPOSITORY, "Yes, I trust this repository\nenter to confirm · esc to cancel", "trust the whole repository"],
  ["the real Claude 2.1.358 home repository trust dialog", CLAUDE_TRUST_HOME_REPOSITORY, "Yes, I trust this repository and my home folder\nenter to confirm · esc to cancel", "also their home folder"],
  ["the every-worktree trust dialog", CLAUDE_TRUST_WORKTREES, "Trust every worktree listed in this folder, now or later?", "trust every worktree"],
];

/** The pty runtime's screen mirror: @xterm/headless at that runtime's default size or a narrower pane, read as it reads. */
class Screen {
  readonly #term: InstanceType<typeof Headless.Terminal>;
  constructor(cols = 120) { this.#term = new Headless.Terminal({ cols, rows: 32, scrollback: 1000, allowProposedApi: true }); }
  write(data: string): Promise<void> { return new Promise((resolve) => this.#term.write(data, resolve)); }
  read(): string {
    const buffer = this.#term.buffer.active;
    return Array.from({ length: this.#term.rows }, (_, row) => buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? "").join("\n");
  }
  /** The menu row the dialog's cursor marks. */
  selected(): string | undefined {
    return this.read().split("\n").map((line) => line.trim()).find((line) => line.startsWith("❯ "));
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** One tmux call, or undefined when tmux says that the session or the server is not there. */
function tmuxOutput(args: string[]): string | undefined {
  try { return execFileSync("tmux", args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }); }
  catch (error) {
    if (/^(?:can't find (?:session|pane): |no server running on |error connecting to .+ \(No such file or directory\))/.test((error as { stderr?: string }).stderr ?? "")) return undefined;
    throw error;
  }
}
const tmuxSessionExists = (): boolean => tmuxOutput(["has-session", "-t", `=${tmuxSession}`]) !== undefined;
/** The menu rows on the panes of the test's own tmux session. */
function tmuxMenuRows(): string[] {
  const panes = tmuxOutput(["list-panes", "-s", "-t", `=${tmuxSession}`, "-F", "#{pane_id}"])?.split("\n").filter(Boolean) ?? [];
  return panes.flatMap((pane) => tmuxOutput(["capture-pane", "-p", "-t", pane])?.split("\n") ?? [])
    .map((line) => line.trim()).filter((line) => /^(?:❯ )?(?:No|Yes), /.test(line));
}
const cellFailures: string[] = [];
async function cell(name: string, body: () => void | Promise<void>): Promise<void> {
  try { await body(); console.log(`PASS ${name}`); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    cellFailures.push(`${name}: ${message}`);
    console.error(`FAIL ${name}: ${message}`);
  }
}

/** Startup choices in both sequence copies and both watches, over real and older dialog screens. */
async function choiceCells(final: string, replies: readonly StartupReply[], ready: readonly string[], blockers: readonly StartupBlocker[]): Promise<void> {
  for (const [impl, Sequence] of [["core", CoreSequence], ["seat", SeatSequence]] as const) {
    await cell(`${impl}: real Claude 2.1.232 trust dialog gets one Enter on the selected Yes`, async () => {
      const screen = new Screen();
      await screen.write(CLAUDE_TRUST);
      const sequence = new Sequence(final, replies, ready);
      const keys: unknown[] = [];
      for (let i = 0; i < 4; i++) {
        const action = sequence.observe(screen.read());
        if (action) keys.push({ ...action, on: screen.selected() });
      }
      assert.deepEqual(keys, [{ key: "Enter", done: false, on: "❯ 1. Yes, I trust this folder" }]);
      await screen.write(CLEAR + CLAUDE_CHANNELS);
      assert.deepEqual(sequence.observe(screen.read()), { key: "Enter", done: true });
      assert.equal(sequence.observe(screen.read()), undefined, "nothing after the final confirmation");
    });
    await cell(`${impl}: real Claude 2.1.301 trust dialog gets Down, then Enter once Yes is selected`, async () => {
      const screen = new Screen();
      await screen.write(CLAUDE_TRUST_NO_FIRST);
      const sequence = new Sequence(final, replies, ready);
      const keys: unknown[] = [];
      const observe = (): void => {
        const action = sequence.observe(screen.read());
        if (action) keys.push({ ...action, on: screen.selected() });
      };
      for (let i = 0; i < 4; i++) observe();
      await screen.write(CLEAR + CLAUDE_TRUST_NO_FIRST_ON_YES);
      for (let i = 0; i < 4; i++) observe();
      assert.deepEqual(keys, [
        { key: "Down", done: false, on: "❯ No, exit" },
        { key: "Enter", done: false, on: "❯ Yes, I trust this folder" },
      ]);
      await screen.write(CLEAR + CLAUDE_CHANNELS);
      assert.deepEqual(sequence.observe(screen.read()), { key: "Enter", done: true });
    });
    await cell(`${impl}: real Claude 2.1.358 inherited trust dialog gets Down, then Enter once Yes is selected`, async () => {
      const screen = new Screen();
      await screen.write(CLAUDE_TRUST_INHERITED);
      const sequence = new Sequence(final, replies, ready, blockers);
      const keys: unknown[] = [];
      const observe = (): void => {
        const action = sequence.observe(screen.read());
        if (action) keys.push({ ...action, on: screen.selected() });
      };
      // The dialog stays on No for as long as Claude has not repainted it, and gets nothing more.
      for (let i = 0; i < 6; i++) observe();
      assert.deepEqual(keys, [{ key: "Down", done: false, on: "❯ No, continue without its permissions" }]);
      await screen.write(CLAUDE_TRUST_INHERITED_DOWN);
      for (let i = 0; i < 4; i++) observe();
      assert.deepEqual(keys.slice(1), [{ key: "Enter", done: false, on: "❯ Yes, I trust this folder" }]);
      await screen.write(CLEAR + CLAUDE_CHANNELS);
      assert.deepEqual(sequence.observe(screen.read()), { key: "Enter", done: true });
    });
    await cell(`${impl}: a No-first trust layout already on Yes gets at most the Enter on that Yes`, () => {
      const exit = new Sequence(final, replies, ready, blockers);
      for (let i = 0; i < 4; i++) assert.equal(exit.observe("No, exit\n❯ Yes, I trust this folder"), undefined, "this layout needs its Down first");
      const inherited = new Sequence(final, replies, ready, blockers);
      const screen = "No, continue without its permissions\n❯ Yes, I trust this folder";
      assert.equal(inherited.observe(screen), undefined, "one snapshot is not a menu yet");
      assert.deepEqual(inherited.observe(screen), { key: "Enter", done: false });
      for (let i = 0; i < 4; i++) assert.equal(inherited.observe(screen), undefined, "never repeat Enter");
    });
    await cell(`${impl}: a repository dialog's title in ordinary output does not hold up the input screen`, async () => {
      const screen = new Screen();
      await screen.write(`${CLAUDE_READY}\x1b[2;1H\x1b[2K  Trust this repository?`);
      const sequence = new Sequence(final, replies, ready, blockers);
      assert.equal(sequence.observe(screen.read()), undefined);
      assert.deepEqual(sequence.observe(screen.read()), { done: true });
    });
    await cell(`${impl}: the inherited No row above a Yes for the whole repository gets no key and is named as the blocker`, async () => {
      const reason = blockers.find((blocker) => blocker.reason.includes("trust the whole repository"))?.reason ?? assert.fail("no repository blocker declared");
      const screen = new Screen();
      await screen.write(CLAUDE_TRUST_REPOSITORY_INHERITED);
      assert.equal(screen.selected(), "❯ No, continue without its permissions");
      const sequence = new Sequence(final, replies, ready, blockers);
      for (let i = 0; i < 6; i++) assert.equal(sequence.observe(screen.read()), undefined);
      assert.equal(sequence.blocked, reason);
      // The rows alone get no key either, so the title is not all that keeps Cotal from answering.
      const rows = new Sequence(final, replies, ready);
      for (let i = 0; i < 6; i++) assert.equal(rows.observe(screen.read()), undefined);
    });
    await cell(`${impl}: numbered trust layout with the cursor on No, exit gets no key`, async () => {
      const screen = new Screen();
      await screen.write(TRUST_ON_NO);
      assert.equal(screen.selected(), "❯ 2. No, exit");
      const sequence = new Sequence(final, replies, ready);
      for (let i = 0; i < 6; i++) assert.equal(sequence.observe(screen.read()), undefined);
    });
    await cell(`${impl}: No-first trust layout gets Down, then Enter only once Yes is selected`, () => {
      const no = "❯ No, exit\nYes, I trust this folder";
      const yes = "No, exit\n❯ Yes, I trust this folder";
      const sequence = new Sequence(final, replies, ready);
      assert.equal(sequence.observe(`Accessing workspace:\n/tmp/${final}\n${no}`), undefined, "a directory containing the final prompt is not a confirmation dialog");
      assert.equal(sequence.observe("Allow Bash? Enter to confirm"), undefined);
      assert.equal(sequence.observe(yes), undefined, "an out-of-order selected row cannot authorize Enter");
      assert.equal(sequence.observe(no), undefined);
      assert.equal(sequence.observe("unrelated screen"), undefined);
      assert.equal(sequence.observe(no), undefined, "changing the screen resets menu stability");
      assert.deepEqual(sequence.observe(no), { key: "Down", done: false });
      assert.equal(sequence.observe(no), undefined, "never repeat Down on the old menu");
      assert.equal(sequence.observe(yes), undefined);
      assert.deepEqual(sequence.observe(yes), { key: "Enter", done: false });
      assert.equal(sequence.observe(yes), undefined, "never repeat Enter");
      assert.deepEqual(sequence.observe(final), { key: "Enter", done: true });
      assert.equal(sequence.observe(no), undefined, "ordinary session input cannot trigger startup replies");
      assert.deepEqual(new Sequence(final, replies, ready).observe(final), { key: "Enter", done: true }, "already trusted workspaces skip optional choices");
    });
    for (const [mode, bytes] of [["bypassPermissions", CLAUDE_READY], ["default", CLAUDE_READY_DEFAULT]]) {
      await cell(`${impl}: real Claude 2.1.301 ready screen in ${mode} mode completes with no key`, async () => {
        const screen = new Screen();
        await screen.write(bytes);
        const sequence = new Sequence(final, replies, ready);
        assert.equal(sequence.observe(screen.read()), undefined, "the first snapshot of the ready screen is not trusted yet");
        assert.deepEqual(sequence.observe(screen.read()), { done: true });
        assert.equal(sequence.observe(screen.read()), undefined, "nothing after the watch is done");
      });
    }
    await cell(`${impl}: ready text needs two consecutive snapshots`, async () => {
      const screen = new Screen();
      await screen.write(CLAUDE_READY);
      const sequence = new Sequence(final, replies, ready);
      assert.equal(sequence.observe(screen.read()), undefined);
      assert.equal(sequence.observe("unrelated screen"), undefined);
      assert.equal(sequence.observe(screen.read()), undefined, "a changed screen resets ready stability");
      assert.deepEqual(sequence.observe(screen.read()), { done: true });
    });
    await cell(`${impl}: real Claude 2.1.232 channel warning still gets one Enter`, async () => {
      const screen = new Screen();
      await screen.write(CLAUDE_CHANNELS);
      // A ready footer on the same screen never wins over the warning.
      await screen.write("\x1b[30;1H  ⏵⏵ bypass permissions on (shift+tab to cycle)");
      const sequence = new Sequence(final, replies, ready);
      assert.deepEqual(sequence.observe(screen.read()), { key: "Enter", done: true });
      assert.equal(sequence.observe(screen.read()), undefined, "exactly one Enter");
    });
    for (const [what, bytes] of UNKNOWN_DIALOGS) {
      await cell(`${impl}: ${what} gets no key and never completes`, async () => {
        const screen = new Screen();
        await screen.write(bytes);
        const sequence = new Sequence(final, replies, ready);
        for (let i = 0; i < 6; i++) assert.equal(sequence.observe(screen.read()), undefined);
      });
    }
    for (const [what, bytes, , words] of BLOCKER_SCREENS) {
      await cell(`${impl}: ${what} gets no key, never completes and is named as the blocker`, async () => {
        const reason = blockers.find((blocker) => blocker.reason.includes(words))?.reason ?? assert.fail(`no blocker names ${words}`);
        const screen = new Screen();
        await screen.write(bytes);
        const sequence = new Sequence(final, replies, ready, blockers);
        for (let i = 0; i < 6; i++) assert.equal(sequence.observe(screen.read()), undefined);
        assert.equal(sequence.blocked, reason);
        // Someone at the pane answers it; the watch then finishes as usual.
        await screen.write(CLEAR + CLAUDE_CHANNELS);
        assert.deepEqual(sequence.observe(screen.read()), { key: "Enter", done: true });
        assert.equal(sequence.blocked, undefined, "a cleared blocker is no longer named");
      });
    }
    for (const [what, name, prompt, title] of FOLDER_QUESTIONS) {
      await cell(`${impl}: ${what} is named in a pane of 80 columns too`, async () => {
        const screen = new Screen(80);
        await screen.write(fixture(`claude-2.1.358-${name}-80.bin`));
        assert.ok(screen.read().split("\n").some((line) => line.trim() === title), "the captured question is on screen");
        const sequence = new Sequence(final, replies, ready, blockers);
        for (let i = 0; i < 6; i++) assert.equal(sequence.observe(screen.read()), undefined);
        assert.equal(sequence.blocked, blockers.find((blocker) => blocker.prompt === prompt)?.reason ?? assert.fail(`no blocker declared for ${prompt}`));
      });
      await cell(`${impl}: the title of ${what} in a conversation does not hold up the input screen`, async () => {
        const screen = new Screen();
        await screen.write(`${CLAUDE_READY}\x1b[2;1H\x1b[2K  ${title}`);
        const sequence = new Sequence(final, replies, ready, blockers);
        assert.equal(sequence.observe(screen.read()), undefined);
        assert.deepEqual(sequence.observe(screen.read()), { done: true });
      });
    }
    await cell(`${impl}: real Claude 2.1.232 trust dialog, then the 2.1.301 ready screen, gets one Enter and completes`, async () => {
      const screen = new Screen();
      // A ready text in the workspace path does not pre-empt the trust dialog.
      await screen.write(edit(CLAUDE_TRUST, CLAUDE_TRUST_PATH, "/tmp/? for shortcuts"));
      const sequence = new Sequence(final, replies, ready);
      const keys: unknown[] = [];
      for (let i = 0; i < 4; i++) {
        const action = sequence.observe(screen.read());
        if (action) keys.push({ ...action, on: screen.selected() });
      }
      assert.deepEqual(keys, [{ key: "Enter", done: false, on: "❯ 1. Yes, I trust this folder" }]);
      await screen.write(CLEAR + CLAUDE_READY);
      assert.equal(sequence.observe(screen.read()), undefined);
      assert.deepEqual(sequence.observe(screen.read()), { done: true });
      assert.equal(sequence.observe(screen.read()), undefined);
    });
    await cell(`${impl}: malformed ready texts are refused`, () => {
      assert.throws(() => new Sequence(final, replies, [""]));
      assert.throws(() => new Sequence(final, replies, [" \x1b[0m "]));
      assert.throws(() => new Sequence(final, replies, [1 as unknown as string]));
      assert.throws(() => new Sequence(final, replies, "? for shortcuts" as unknown as string[]));
      assert.throws(() => new Sequence(final, replies, Array(9).fill("ready")));
    });
    await cell(`${impl}: malformed startup choices are refused`, () => {
      assert.throws(() => new Sequence("", replies));
      assert.throws(() => new Sequence("final", [{ prompt: "choice", key: "Escape" as "Down" }]));
      assert.throws(() => new Sequence("final", [{ prompt: "choice", key: "Enter", optional: "yes" as unknown as boolean }]));
    });
    await cell(`${impl}: malformed startup blockers are refused`, () => {
      assert.throws(() => new Sequence(final, replies, ready, [{ prompt: " \x1b[0m ", reason: "reason" }]));
      assert.throws(() => new Sequence(final, replies, ready, [{ prompt: "screen", reason: " " }]));
      assert.throws(() => new Sequence(final, replies, ready, [{ prompt: "screen" } as StartupBlocker]));
      assert.throws(() => new Sequence(final, replies, ready, Array(17).fill({ prompt: "screen", reason: "reason" })));
    });
  }

  // Both watches poll the screen on their own timers. Each test answers a key as Claude does:
  // Down repaints the inherited dialog with Yes selected, and Enter on a trust dialog paints the next
  // screen, the channel warning or the input screen.
  const watch = async (next: string, presses: number, arm: (read: () => string, key: (key: "Down" | "Enter") => void) => () => void, first = CLAUDE_TRUST) => {
    const screen = new Screen();
    await screen.write(first);
    const pressed: string[] = [];
    let reads = 0;
    const stop = arm(() => { reads++; return screen.read(); }, (key) => {
      pressed.push(`${key} on ${screen.selected()}`);
      if (key === "Down") void screen.write(CLAUDE_TRUST_INHERITED_DOWN);
      else if (pressed.filter((press) => press.startsWith("Enter")).length === 1) void screen.write(CLEAR + next);
    });
    for (let waited = 0; waited < 4_000 && pressed.length < presses; waited += 50) await sleep(50);
    await sleep(1_000); // no key once the watch is done, and no further screen reads
    const settled = reads;
    await sleep(750);
    stop();
    return { pressed, polling: reads > settled, reads };
  };
  type Ended = (outcome: string) => void;
  const seatGate = (failures: string[], choices = replies, stops = blockers, ended?: Ended) => (read: () => string, key: (key: "Down" | "Enter") => void) => {
    const gate = new StartupConfirmGate(final, choices, ready, stops);
    gate.arm(new ConnectorDiagnosticReader(), { report: (message) => failures.push(message), stop: () => {} }, { read, key });
    return () => { ended?.(gate.outcome); gate.disarm(); };
  };
  const coreWatch = (failures: string[], choices = replies, stops = blockers, ended?: Ended) => (read: () => string, key: (key: "Down" | "Enter") => void) => {
    let open = true;
    confirmWatch(final, choices, ready, stops)({
      read: () => open ? read() : undefined,
      enter: () => key("Enter"), down: () => key("Down"), fail: (message) => failures.push(message), settled: ended,
    });
    return () => { open = false; };
  };
  for (const [name, arm] of [["seat gate", seatGate], ["core watch", coreWatch]] as const) {
    await cell(`${name}: real Claude 2.1.232 trust and channel dialogs get one Enter each`, async () => {
      const failures: string[] = [];
      const { pressed, polling } = await watch(CLAUDE_CHANNELS, 2, arm(failures));
      assert.deepEqual(pressed, ["Enter on ❯ 1. Yes, I trust this folder", "Enter on ❯ 1. I am using this for local development"]);
      assert.equal(polling, false, "the watch stops after the final confirmation");
      assert.deepEqual(failures, []);
    });
    await cell(`${name}: real Claude 2.1.358 inherited trust dialog gets Down on No, Enter on Yes, then the channel Enter`, async () => {
      const failures: string[] = [];
      const outcomes: string[] = [];
      const { pressed, polling } = await watch(CLAUDE_CHANNELS, 3, arm(failures, replies, blockers, (outcome) => outcomes.push(outcome)), CLAUDE_TRUST_INHERITED);
      assert.deepEqual(pressed, ["Down on ❯ No, continue without its permissions", "Enter on ❯ Yes, I trust this folder", "Enter on ❯ 1. I am using this for local development"]);
      assert.equal(polling, false, "the watch stops after the final confirmation");
      assert.deepEqual(failures, []);
      assert.deepEqual(outcomes, ["confirmed"]);
    });
    await cell(`${name}: real Claude 2.1.232 trust, then the 2.1.301 ready screen, gets one Enter and stops`, async () => {
      const failures: string[] = [];
      const { pressed, polling } = await watch(CLAUDE_READY, 1, arm(failures));
      assert.deepEqual(pressed, ["Enter on ❯ 1. Yes, I trust this folder"]);
      assert.equal(polling, false, "the watch stops on the ready screen");
      assert.deepEqual(failures, []);
    });
    // No blockers either: a launch that declares ready texts alone still reads the screen.
    await cell(`${name}: a launch with no startup choices reads the screen and stops on the ready screen`, async () => {
      const failures: string[] = [];
      const { pressed, polling, reads } = await watch(CLAUDE_READY, 0, arm(failures, [], []), CLAUDE_READY);
      assert.deepEqual(pressed, []);
      assert.ok(reads >= 2, "ready texts are read from the screen, which needs two snapshots");
      assert.equal(polling, false, "the watch stops on the ready screen");
      assert.deepEqual(failures, []);
    });
  }
  await Promise.all([BLOCKER_SCREENS[2]!, BLOCKER_SCREENS[8]!].map(([what, bytes, , words]) => cell(`seat gate and core watch: ${what} left on screen gets no key and fails at the bound naming it`, async () => {
    const reason = blockers.find((blocker) => blocker.reason.includes(words))?.reason ?? assert.fail(`no blocker names ${words}`);
    const runs = [seatGate, coreWatch].map(async (arm) => {
      const failures: string[] = [];
      const pressed: string[] = [];
      const screen = new Screen();
      await screen.write(bytes);
      const started = Date.now();
      const stop = arm(failures)(() => screen.read(), (key) => pressed.push(key));
      for (let waited = 0; waited < 17_000 && failures.length === 0; waited += 100) await sleep(100);
      const after = Date.now() - started;
      stop();
      return { failures, pressed, after };
    });
    for (const { failures, pressed, after } of await Promise.all(runs)) {
      assert.deepEqual(pressed, [], "the screen is never answered");
      assert.ok(after >= 14_500, `a person at the pane has the whole bound to answer (failed after ${after}ms)`);
      assert.deepEqual(failures, [`Cotal startup confirmation failed: ${reason}`]);
    }
  })));
}

/** A once launch's channel notice in both sequence copies and both watches. The gate's Enter does not
 * end the watch: only the notice on a later screen confirms it, within a bound counted from that Enter. */
async function noticeCells(final: string, replies: readonly StartupReply[], ready: readonly string[], blockers: readonly StartupBlocker[], notice: string): Promise<void> {
  // The input screen with Claude's banner for an admitted channel (its text in Claude 2.1.314) on its
  // top row, and a screen showing the notice alone. The recorded input screen clears the screen as it
  // paints, so the banner is drawn after it.
  const NOTICE_SCREEN = `${CLAUDE_READY}\x1b[1;1H\x1b[2K  Channels (experimental) ${notice} · restart without --dangerously-load-development-channels to stop`;
  const NOTICE_ONLY = CLEAR + `  ${notice}`;
  const reason = blockers.find((blocker) => blocker.prompt === BLOCKER_SCREENS[2][2])?.reason ?? assert.fail("no Bypass Permissions blocker declared");
  for (const [impl, Sequence] of [["core", CoreSequence], ["seat", SeatSequence]] as const) {
    await cell(`${impl}: a once launch's gate gets one Enter, and only the notice on a later screen confirms it`, async () => {
      const screen = new Screen();
      const sequence = new Sequence(final, replies, ready, blockers, notice);
      await screen.write(CLEAR + CLAUDE_CHANNELS);
      assert.deepEqual(sequence.observe(screen.read()), { key: "Enter", done: false });
      assert.equal(sequence.awaitingNotice, true);
      assert.equal(sequence.observe(screen.read()), undefined, "the gate still on screen gets no second Enter");
      await screen.write(CLAUDE_READY);
      assert.equal(sequence.observe(screen.read()), undefined);
      assert.equal(sequence.observe(screen.read()), undefined, "the input screen does not end the watch after the Enter");
      assert.equal(sequence.outcome, undefined);
      await screen.write(NOTICE_SCREEN);
      assert.deepEqual(sequence.observe(screen.read()), { done: true });
      assert.equal(sequence.outcome, "confirmed");
      assert.equal(sequence.awaitingNotice, false);
      assert.equal(sequence.observe(screen.read()), undefined, "nothing after the notice");
    });
    await cell(`${impl}: the notice before any gate confirms nothing, and the input screen still ends the watch as ready`, async () => {
      const screen = new Screen();
      const sequence = new Sequence(final, replies, ready, blockers, notice);
      await screen.write(NOTICE_ONLY);
      assert.equal(sequence.observe(screen.read()), undefined);
      assert.equal(sequence.observe(screen.read()), undefined);
      assert.equal(sequence.outcome, undefined);
      await screen.write(CLAUDE_READY);
      assert.equal(sequence.observe(screen.read()), undefined);
      assert.deepEqual(sequence.observe(screen.read()), { done: true });
      assert.equal(sequence.outcome, "ready", "a startup that skips the gate is ready, never confirmed");
    });
    await cell(`${impl}: a blocker after the gate's Enter gets no key, and the notice confirms once it is gone`, async () => {
      const screen = new Screen();
      const sequence = new Sequence(final, replies, ready, blockers, notice);
      await screen.write(CLEAR + CLAUDE_CHANNELS);
      assert.deepEqual(sequence.observe(screen.read()), { key: "Enter", done: false });
      await screen.write(CLAUDE_BYPASS);
      assert.equal(sequence.observe(screen.read()), undefined);
      assert.equal(sequence.blocked, reason);
      await screen.write(NOTICE_SCREEN);
      assert.deepEqual(sequence.observe(screen.read()), { done: true });
      assert.equal(sequence.outcome, "confirmed");
    });
    await cell(`${impl}: a notice its pane wrapped confirms at every width from 20 to 120, however many lines it takes`, async () => {
      // Claude's banner as a narrow pane wraps it: by word as Claude 2.1.314 lays it out, with its bar
      // beside each line, and by the terminal as one line wider than the pane.
      const banner = `Channels (experimental) ${notice} · restart without --dangerously-load-development-channels to stop`;
      const byWord = (width: number): string => {
        const rows: string[] = [];
        for (const word of banner.split(" ")) {
          const last = rows.length - 1;
          if (last >= 0 && rows[last]!.length + 1 + word.length <= width) rows[last] += ` ${word}`;
          else rows.push(word);
        }
        return rows.map((row) => `▎ ${row}`).join("\r\n");
      };
      const missed: string[] = [];
      for (let width = 20; width <= 120; width++) {
        for (const [wrap, text] of [["word", byWord(width - 2)], ["terminal", `▎ ${banner}`]] as const) {
          const gate = new Screen();
          const sequence = new Sequence(final, replies, ready, blockers, notice);
          await gate.write(CLEAR + CLAUDE_CHANNELS);
          assert.deepEqual(sequence.observe(gate.read()), { key: "Enter", done: false });
          const pane = new Screen(width);
          await pane.write(CLEAR + text);
          if (sequence.observe(pane.read())?.done !== true || sequence.outcome !== "confirmed") missed.push(`${wrap} ${width}`);
        }
      }
      assert.deepEqual(missed, [], "every wrapped banner confirms");
    });
    await cell(`${impl}: malformed notices are refused`, () => {
      assert.throws(() => new Sequence(final, replies, ready, blockers, ""));
      assert.throws(() => new Sequence(final, replies, ready, blockers, " \x1b[0m "));
      assert.throws(() => new Sequence(final, replies, ready, blockers, 1 as unknown as string));
      assert.throws(() => new Sequence(final, replies, ready, blockers, "x".repeat(1025)));
    });
  }

  // Each watch reads a screen that paints the gate after `gateAt`, and on the gate's Enter paints the
  // input screen, then the notice after `noticeAfter` (never when undefined). `gone` makes reads
  // answer undefined, `broken` makes them throw, both from the Enter on.
  type Run = { gateAt: number; noticeAfter?: number; gone?: boolean; broken?: boolean; until: number; disarmAt?: number };
  type Watch = { pressed: string[]; failures: string[]; outcome: () => string | undefined; failedAt: number | undefined; enteredAt: number | undefined };
  const drive = async (run: Run, arm: (read: () => string | undefined, key: (key: "Down" | "Enter") => void, w: Watch) => () => void): Promise<Watch> => {
    const screen = new Screen();
    await screen.write(CLEAR);
    const start = Date.now();
    const w: Watch = { pressed: [], failures: [], outcome: () => undefined, failedAt: undefined, enteredAt: undefined };
    const gate = setTimeout(() => void screen.write(CLEAR + CLAUDE_CHANNELS), run.gateAt);
    let noticeTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = arm(() => {
      if (w.enteredAt !== undefined && run.gone) return undefined;
      if (w.enteredAt !== undefined && run.broken) throw new Error("screen read failed");
      return screen.read();
    }, (key) => {
      w.pressed.push(key);
      if (key !== "Enter" || w.enteredAt !== undefined) return;
      w.enteredAt = Date.now() - start;
      void screen.write(CLAUDE_READY);
      if (run.noticeAfter !== undefined) noticeTimer = setTimeout(() => void screen.write(NOTICE_SCREEN), run.noticeAfter);
    }, w);
    const disarm = run.disarmAt === undefined ? undefined : setTimeout(stop, run.disarmAt);
    for (let waited = 0; waited < run.until && w.failures.length === 0 && w.outcome() !== "confirmed"; waited += 100) await sleep(100);
    if (w.failures.length) w.failedAt = Date.now() - start;
    await sleep(500);
    clearTimeout(gate); clearTimeout(noticeTimer); clearTimeout(disarm);
    stop();
    return w;
  };
  const seatGate = (read: () => string | undefined, key: (key: "Down" | "Enter") => void, w: Watch) => {
    const gate = new StartupConfirmGate(final, replies, ready, blockers, notice);
    w.outcome = () => gate.outcome;
    // The seat gate's pane reads a mirror that is always there; a gone child disarms it instead.
    gate.arm(new ConnectorDiagnosticReader(), { report: (message) => w.failures.push(message), stop: () => {} }, { read: () => read() ?? "", key });
    return () => gate.disarm();
  };
  const coreWatch = (read: () => string | undefined, key: (key: "Down" | "Enter") => void, w: Watch) => {
    let open = true;
    let outcome: string | undefined;
    w.outcome = () => outcome;
    confirmWatch(final, replies, ready, blockers, notice)({
      read: () => open ? read() : undefined,
      enter: () => key("Enter"), down: () => key("Down"), fail: (message) => w.failures.push(message),
      settled: (value) => { outcome ??= value; },
    });
    return () => { open = false; };
  };
  const watches = [["seat gate", seatGate], ["core watch", coreWatch]] as const;
  const noticeFailure = `Cotal startup confirmation failed: notice ${JSON.stringify(notice)} did not appear within 15000ms of answering ${JSON.stringify(final)}.`;
  // The gate is painted 8 s in and the notice 12 s after its Enter: past the first 15 s, inside the
  // notice's own bound. Without the notice the failure comes 15 s after the Enter, never at 15 s.
  await cell("seat gate and core watch: the notice confirms inside its own bound from the Enter, past the gate's bound", async () => {
    const runs = await Promise.all(watches.map(([, arm]) => drive({ gateAt: 8_000, noticeAfter: 12_000, until: 26_000 }, arm)));
    for (const w of runs) {
      assert.deepEqual(w.pressed, ["Enter"], "one Enter, on the gate");
      assert.deepEqual(w.failures, []);
      assert.equal(w.outcome(), "confirmed");
    }
  });
  await cell("seat gate and core watch: a gate answered without its notice fails 15 s after the Enter, naming the notice", async () => {
    const runs = await Promise.all(watches.map(([, arm]) => drive({ gateAt: 8_000, until: 30_000 }, arm)));
    for (const w of runs) {
      assert.deepEqual(w.pressed, ["Enter"], "one Enter, on the gate");
      assert.deepEqual(w.failures, [noticeFailure]);
      assert.equal(w.outcome(), "failed");
      assert.ok(w.enteredAt !== undefined && w.failedAt !== undefined && w.failedAt - w.enteredAt >= 14_500, `the bound counts from the Enter (entered ${w.enteredAt}ms, failed ${w.failedAt}ms)`);
    }
  });
  await cell("core watch: a child gone while its notice is awaited ends exited, with no failure", async () => {
    const w = await drive({ gateAt: 0, gone: true, until: 3_000 }, coreWatch);
    assert.deepEqual(w.pressed, ["Enter"]);
    assert.deepEqual(w.failures, []);
    assert.equal(w.outcome(), "exited");
  });
  await cell("core watch: a screen read that fails while the notice is awaited ends failed", async () => {
    const w = await drive({ gateAt: 0, broken: true, until: 3_000 }, coreWatch);
    assert.deepEqual(w.pressed, ["Enter"]);
    assert.deepEqual(w.failures, ["Cotal startup confirmation failed: screen read failed"]);
    assert.equal(w.outcome(), "failed");
  });
  await cell("seat gate: a gate disarmed while its notice is awaited records failed, never confirmed", async () => {
    const w = await drive({ gateAt: 0, noticeAfter: 3_000, disarmAt: 1_500, until: 5_000 }, seatGate);
    assert.deepEqual(w.pressed, ["Enter"]);
    assert.deepEqual(w.failures, []);
    assert.equal(w.outcome(), "failed", "a notice painted after the disarm does not change the outcome");
  });
  console.log("CLAUDE WORKSPACE TRUST CELLS COMPLETE");
  assert.equal(cellFailures.length, 0, cellFailures.join("\n"));
}

try {
  const spec = claudeConnector.buildLaunch({ ...opts, cwd });
  assert.equal(readFileSync(state, "utf8"), initial, "connector construction never rewrites host trust state");
  assert.ok(spec.confirmBefore?.length, "managed untrusted cwd declares native startup choices");
  const foreground = claudeConnector.buildLaunch(opts);
  const onceSpec = claudeConnector.buildLaunch({ ...opts, cwd, once: true });
  assert.equal(foreground.confirmBefore, undefined, "foreground workspace trust stays interactive");
  assert.equal(spec.env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1", "native test traffic suppression reaches the actual child");
  assert.ok(!spec.args.includes("--dangerously-skip-permissions"));
  assert.equal(spec.args[spec.args.indexOf("--permission-mode") + 1], "default");
  discardLaunchArtifacts(spec.artifacts); discardLaunchArtifacts(foreground.artifacts); discardLaunchArtifacts(onceSpec.artifacts);
  console.log("PASS managed launch configuration and foreground preservation");
  await cell("every Claude launch declares its input screen as ready", () => {
    assert.deepEqual(spec.confirmReady, ["(shift+tab to cycle)", "? for shortcuts", "manual mode on"]);
    assert.deepEqual(foreground.confirmReady, spec.confirmReady, "a launch with no workspace also ends its watch on the input screen");
  });
  await cell("every Claude launch declares the screens Cotal never answers", () => {
    assert.deepEqual(spec.confirmBlockers?.map((blocker) => blocker.prompt), BLOCKER_SCREENS.map(([, , prompt]) => prompt));
    assert.deepEqual(foreground.confirmBlockers, spec.confirmBlockers, "a launch with no workspace declares them too");
  });
  await cell("only a once Claude launch waits for the channel notice, and a once seat needs it confirmed", () => {
    assert.equal(spec.confirmNotice, undefined, "an ordinary launch ends its watch on the gate's Enter");
    assert.equal(foreground.confirmNotice, undefined);
    assert.equal(onceSpec.confirmNotice, "messages from server:cotal inject directly in this session");
    assert.ok(claudeConnector.onceNeedsConfirmed, "the connector declares that a once seat needs a confirmed startup");
    assert.deepEqual([onceSpec.confirm, onceSpec.confirmBefore, onceSpec.confirmReady, onceSpec.confirmBlockers], [spec.confirm, spec.confirmBefore, spec.confirmReady, spec.confirmBlockers]);
  });
  await choiceCells(spec.confirm!, spec.confirmBefore!, spec.confirmReady!, spec.confirmBlockers!);
  await noticeCells(onceSpec.confirm!, onceSpec.confirmBefore!, onceSpec.confirmReady!, onceSpec.confirmBlockers!, onceSpec.confirmNotice!);

  if (process.argv.includes("--live")) {
    const binary = cotalOriginal.get("COTAL_TEST_CLAUDE_BINARY");
    if (!binary || !existsSync(binary)) throw new Error("--live requires COTAL_TEST_CLAUDE_BINARY naming the installed Claude binary");
    const runtimes: [string, Runtime][] = [
      ["pty", new LegacyPtyRuntime()],
      ["custody", new CustodialPtyRuntime(join(root, "seats"))],
      ["tmux", new TmuxRuntime(tmuxSession)],
    ];
    const failures: string[] = [];
    const trustedIn = (dir: string): boolean => JSON.parse(readFileSync(state, "utf8")).projects?.[dir]?.hasTrustDialogAccepted === true;
    // Claude writes its own copy of this file back as it closes, so an entry added between two launches can be
    // lost. Every parent is trusted before the first launch.
    const saved = JSON.parse(readFileSync(state, "utf8"));
    const parents = Object.fromEntries(runtimes.map(([name]) => [join(root, name, "inherited"), { hasTrustDialogAccepted: true }]));
    writeFileSync(state, JSON.stringify({ ...saved, projects: { ...saved.projects, ...parents } }));
    for (const [name, runtime] of runtimes) for (const inherited of [false, true]) {
      const parent = join(root, name, inherited ? "inherited" : "new");
      const work = join(parent, "WARNING: Loading development channels"); mkdirSync(join(work, ".claude"), { recursive: true });
      if (inherited) {
        // The parent is trusted and the folder brings a permission allow list, which that Yes does not
        // cover. Claude 2.1.358 asks for the folder again; an older Claude may not, and then fails here.
        writeFileSync(join(work, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } }));
      }
      const native = claudeConnector.buildLaunch({ ...opts, cwd: work, resolvedBinaries: { claude: binary } });
      // Dummy auth cannot enable development channels. This native-only probe stops after trust;
      // no initial prompt/model request is sent, and it never claims a mesh join or channel approval.
      if (name === "tmux") {
        assert.equal(tmuxSessionExists(), false, "test session must not exist before this launch");
        ownsTmuxSession = true;
      }
      assert.equal(trustedIn(work), false, `${name}: the folder is not trusted before its launch`);
      assert.equal(trustedIn(parent), inherited, `${name}: its parent is ${inherited ? "" : "not "}trusted before its launch`);
      const handle = runtime.spawn(`trust-${name}${inherited ? "-inherited" : ""}`, native, work);
      let trusted = false;
      const selected: string[] = [];
      try {
        const deadline = Date.now() + 12_000;
        while (Date.now() < deadline && handle.status() === "running") {
          if (name === "tmux") for (const row of tmuxMenuRows()) if (row.startsWith("❯ ") && selected.at(-1) !== row) selected.push(row);
          if (trustedIn(work)) { trusted = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.ok(trusted, inherited
          ? `${name}: native Claude accepts a folder whose permissions its trusted parent does not cover`
          : `${name}: native Claude accepts managed workspace trust automatically`);
        // tmux shows which menu Claude drew; the other two runtimes have no screen to read here.
        if (name === "tmux" && inherited) assert.deepEqual(selected.slice(0, 2), ["❯ No, continue without its permissions", "❯ Yes, I trust this folder"], `tmux: Claude drew the inherited layout and Yes was selected before its Enter (saw ${JSON.stringify(selected)})`);
        console.log(`PASS ${name}: real Claude persisted trust ${inherited ? "for a folder under a trusted parent " : ""}through its own dialog; no model request`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(message);
        console.error(`FAIL ${message}`);
      } finally {
        handle.stop({ graceful: false });
        await handle.waitForExit?.();
        discardLaunchArtifacts(native.artifacts);
        // The session closes with its last window, which ends the test's claim on that name.
        for (let waited = 0; ownsTmuxSession && waited < 5_000; waited += 100) {
          if (tmuxSessionExists()) await sleep(100); else ownsTmuxSession = false;
        }
      }
    }
    console.log("CLAUDE WORKSPACE TRUST NATIVE COMPLETE");
    assert.equal(failures.length, 0, failures.join("\n"));
  }
  emitSentinel({ passed: counted.cells(), failed: 0 });
} finally {
  if (ownsTmuxSession) tmuxOutput(["kill-session", "-t", `=${tmuxSession}`]);
  for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
  Object.assign(process.env, original);
  for (const [key, value] of cotalOriginal) process.env[key] = value;
  rmSync(root, { recursive: true, force: true });
}
