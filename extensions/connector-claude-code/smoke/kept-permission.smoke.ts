/**
 * The permission mode a Claude Code agent comes back in. A launch that starts it again starts in the mode the agent's
 * first launch names, or in the one it was last in where that asks more. This suite builds those launches with the real
 * connector for each pair of modes, with and without Claude's terminal, and lets a real `StructuredSeat` record a change.
 * No Claude, no broker and no Manager.
 *
 * Run: pnpm smoke:claude-kept-permission
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshAgent } from "@cotal-ai/connector-core";
import { discardLaunchArtifacts, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { claudeConnector } from "../src/extension.js";
import { STRUCTURED_PLAN_ENV } from "../src/structured-launch.js";
import { StructuredPrompts } from "../src/structured-prompts.js";
import { StructuredSeat } from "../src/structured-seat.js";
import { ClaudeControlRefused, type ClaudeStructuredTransport } from "../src/structured-transport.js";

if (process.platform !== "linux") skipSuite("Claude Code runs with and without its terminal on Linux only");
const { check, finish } = createSuite();

const root = realpathSync(mkdtempSync(join(tmpdir(), "claude-kept-permission-")));
const cwd = join(root, "project"), profile = join(root, "profile"), claude = join(root, "claude");
for (const dir of [cwd, profile, join(root, "home"), join(root, "tmp")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
Object.assign(process.env, { HOME: join(root, "home"), USERPROFILE: join(root, "home"), CLAUDE_CONFIG_DIR: profile, COTAL_HOME: join(root, "cotal"), TMPDIR: join(root, "tmp") });
writeFileSync(claude, "#!/bin/sh\necho '2.1.358 (Claude Code)'\n", { mode: 0o755 });
writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["seat.cjs"] } } }));
const SESSION = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b", UID = "a".repeat(32);
const project = join(profile, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
mkdirSync(project, { recursive: true, mode: 0o700 });
writeFileSync(join(project, `${SESSION}.jsonl`), `${JSON.stringify({ type: "user", cwd, sessionId: SESSION })}\n`, { mode: 0o600 });

const stateOf = (uid: string): string => join(root, ".cotal", "claude-sessions", `keeper-${uid}.json`), state = stateOf(UID);
mkdirSync(join(root, ".cotal", "claude-sessions"), { recursive: true, mode: 0o700 });
const record = (permissionMode?: unknown): void => writeFileSync(state, JSON.stringify({ version: 1, sessionId: SESSION, status: "quit", permissionMode }), { mode: 0o600 });
const recorded = (path = state): { sessionId?: string; permissionMode?: string } => JSON.parse(readFileSync(path, "utf8")) as { sessionId?: string; permissionMode?: string };
const said: string[] = [], print = console.error;
console.error = (...args: unknown[]) => { said.push(args.map(String).join(" ")); print(...args); };

const STRUCTURED = { "seat-mode": "structured" };
type Extra = Partial<LaunchOpts>;
type Started = { mode?: string; skips: boolean; fallback?: string; denies: string };
/** The mode the launch starts Claude in, or why there is none. */
async function start(extra: Extra): Promise<Started | string> {
  let spec: LaunchSpec;
  try {
    spec = await claudeConnector.buildManagedLaunch!({ space: "smoke", name: "keeper", events: false, cwd, workspaceRoot: root, lifecycleUid: UID, resolvedBinaries: { claude }, fullAccess: true, ...extra } as LaunchOpts);
  } catch (error) { return (error as Error).message; }
  try {
    const path = spec.env?.[STRUCTURED_PLAN_ENV];
    const plan = path === undefined ? undefined : JSON.parse(readFileSync(path, "utf8")) as { args: string[]; permissionFallback?: string };
    const args = plan?.args ?? spec.args, at = args.indexOf("--permission-mode");
    return { mode: at < 0 ? undefined : args[at + 1], skips: args.includes("--dangerously-skip-permissions"), denies: args.filter((_, i) => args[i - 1] === "--disallowedTools").join(","), ...(plan?.permissionFallback ? { fallback: plan.permissionFallback } : {}) };
  } finally { discardLaunchArtifacts(spec.artifacts); }
}
/** The same for an agent whose record says it was last in `last`. */
const comesBack = async (launchOptions: Extra["launchOptions"], last: unknown, extra: Extra = {}): Promise<Started | string> => {
  record(last);
  return start({ launchOptions, reopenSession: SESSION, ...extra });
};
const modeOf = (started: Started | string): string | undefined => typeof started === "string" ? started : started.skips ? "skips" : started.mode;

// From the mode that asks for everything to the one that asks for nothing. `plan` asks as much as `default`.
const ORDER = ["default", "acceptEdits", "auto", "bypassPermissions"];
const LAST: readonly [string, number][] = [["plan", 0], ...ORDER.map((mode, rank): [string, number] => [mode, rank]), ["a mode Cotal doesn't know", 0]];
try {
  for (const [what, seat] of [["in its terminal", {}], ["without its terminal", STRUCTURED]] as const) for (const [rank, named] of ORDER.entries()) {
    const got: Record<string, unknown> = {}, want: Record<string, unknown> = {};
    for (const how of ["reopenSession", "continueSession"] as const) for (const [last, asked] of LAST) {
      record(last);
      got[`${how}, last ${last}`] = modeOf(await start({ launchOptions: { ...seat, "permission-mode": named }, [how]: SESSION }));
      want[`${how}, last ${last}`] = ORDER[Math.min(rank, asked)];
    }
    check(`${what}, an agent started in ${named} comes back in it or in the lower mode it was last in`, JSON.stringify(got) === JSON.stringify(want), got);
  }

  const guarded = { terminal: await start({}), structured: await start({ launchOptions: STRUCTURED }) };
  check("with and without its terminal, an agent's file tools are denied the record of its mode and its Manager's records",
    Object.values(guarded).every((started) => typeof started !== "string" && ["claude-sessions", "run"].every((folder) => started.denies.includes(`Edit(/${root}/.cotal/${folder}/**)`))), guarded);

  const unnamed = { asked: await comesBack(undefined, "default"), older: await comesBack(undefined, undefined) };
  check("an agent whose launch named no mode comes back in Ask when it was last in it, and in Auto when no mode was recorded",
    modeOf(unnamed.asked) === "default" && modeOf(unnamed.older) === "auto", unnamed);
  rmSync(state);
  check("without a record it comes back as it started", modeOf(await start({ reopenSession: SESSION })) === "auto");
  const own = await comesBack(STRUCTURED, "auto");
  check("a structured agent whose launch named no mode asks, whatever it was last in", modeOf(own) === "default", own);
  const first = await comesBack(undefined, "default", { claudeSeatMode: "first-run-structured" });
  check("one that Cotal started structured by itself comes back in Ask when it was last in it", modeOf(first) === "default" && (first as Started).fallback === undefined, first);

  const damaged: Record<string, unknown> = {}, lines: string[] = [];
  for (const [what, text] of [["a number", JSON.stringify({ version: 1, sessionId: SESSION, status: "quit", permissionMode: 7 })], ["an empty name", JSON.stringify({ version: 1, sessionId: SESSION, status: "quit", permissionMode: "" })],
    ["half a file", '{"version":1,"sess'], ["no record", "[]"]] as const) {
    writeFileSync(state, text, { mode: 0o600 });
    const before = said.length;
    damaged[what] = modeOf(await start({ launchOptions: { "permission-mode": "auto" }, reopenSession: SESSION }));
    lines.push(...said.slice(before));
  }
  check("a record that can't be read counts as Ask", Object.values(damaged).every((mode) => mode === "default"), damaged);
  check("and each time one line says so", lines.length === 4 && lines.every((line) => line === "! keeper: its last permission mode couldn't be read, so it asks before it acts"), lines);

  const skips = { "dangerously-skip-permissions": "" };
  const skipped = { lower: await comesBack(skips, "acceptEdits"), same: await comesBack(skips, "bypassPermissions") };
  check("an agent started with dangerously-skip-permissions loses that flag when it was last in a lower mode, and keeps it otherwise",
    modeOf(skipped.lower) === "acceptEdits" && modeOf(skipped.same) === "skips", skipped);
  const never = await comesBack({ "permission-mode": "dontAsk" }, "acceptEdits");
  check("an agent started in a mode Cotal doesn't rank comes back in that mode", modeOf(never) === "dontAsk", never);
  const asks = await comesBack(undefined, "auto", { askPermissions: true });
  check("an agent started with askPermissions stays in Ask", modeOf(asks) === "default", asks);

  const policy = async (fixed: string[], named: string, last: string): Promise<string | undefined> =>
    modeOf(await comesBack({ ...STRUCTURED, "permission-mode": named }, last, { fixedOptions: { "permission-mode": fixed } }));
  const policies = [await policy(["default", "acceptEdits", "bypassPermissions"], "bypassPermissions", "acceptEdits"), await policy(["acceptEdits", "auto"], "auto", "default"),
    await policy(["default", "auto"], "auto", "acceptEdits"), await policy(["plan", "auto"], "auto", "plan")];
  check("a launcher's policy still holds, so the agent comes back in the highest mode it names that isn't above the last one, or in its lowest",
    JSON.stringify(policies) === JSON.stringify(["acceptEdits", "acceptEdits", "default", "plan"]), policies);

  for (const [what, fixed, named, mode, notices] of [
    ["one that names Auto alone leaves an agent in Auto", ["auto"], "auto", "auto", 0],
    ["one that names Full access alone leaves an agent in Full access", ["bypassPermissions"], "bypassPermissions", "bypassPermissions", 0],
    ["one that also names Ask brings an agent back in Ask, with the line that says so", ["default", "auto"], "auto", "default", 1],
  ] as const) {
    writeFileSync(state, '{"version":1,"sess', { mode: 0o600 });
    const before = said.length;
    const got = modeOf(await start({ launchOptions: { ...STRUCTURED, "permission-mode": named }, fixedOptions: { "permission-mode": [...fixed] }, reopenSession: SESSION }));
    const lines = said.slice(before).filter((line) => line.includes("permission mode"));
    check(`with a record that can't be read and a launcher's policy, ${what}`, got === mode && lines.length === notices, { got, lines });
  }

  await comesBack({ "permission-mode": "auto" }, "default");
  const lowered = recorded();
  const again = await start({ launchOptions: { "permission-mode": "auto" }, reopenSession: SESSION });
  check("a lowered mode is recorded by the launch itself, so it holds for the next one", lowered.permissionMode === "default" && lowered.sessionId === SESSION && modeOf(again) === "default", { lowered, again });
  record("default");
  const [copy, other] = ["b".repeat(32), "c".repeat(32)];
  const fork = await start({ launchOptions: { "permission-mode": "auto" }, resume: SESSION, lifecycleUid: copy });
  const fresh = await start({ launchOptions: { "permission-mode": "acceptEdits" }, lifecycleUid: other });
  check("another agent, with a copy of the conversation or without, starts in its own launch's mode", modeOf(fork) === "auto" && modeOf(fresh) === "acceptEdits", { fork, fresh });
  check("and each launch records the mode it starts in", recorded(stateOf(copy)).permissionMode === "auto" && recorded(stateOf(other)).permissionMode === "acceptEdits", [recorded(stateOf(copy)), recorded(stateOf(other))]);
  const anew = await comesBack({ "permission-mode": "auto" }, "default", { reopenSession: undefined, resume: SESSION });
  check("the agent itself stays in the lower mode when its conversation is copied again", modeOf(anew) === "default", anew);
  record("default");
  const looked = await start({ launchOptions: { "permission-mode": "auto" }, reopenSession: SESSION, validateOnly: true });
  check("a launch that is only checked leaves the record as it is", typeof looked !== "string" && recorded().permissionMode === "default", { looked, recorded: recorded() });

  // A change at an agent without its terminal goes through Cotal, which records it.
  process.env.COTAL_CLAUDE_SESSION_STATE = state;
  record("auto");
  let mode = "auto", asked: () => unknown = () => ({});
  const transport = { send: async () => {}, ask: async (request: { subtype: string; mode?: string }) => {
    if (request.subtype === "initialize") return { current_permission_mode: mode };
    if (request.subtype !== "set_permission_mode") return {};
    const reply = asked();
    mode = request.mode!;
    return reply;
  } } as unknown as ClaudeStructuredTransport;
  const agent = new MeshAgent({ space: "smoke", name: "keeper", servers: "nats://127.0.0.1:1", kind: "agent", tls: false, managerInstanceId: "m".repeat(26),
    subscribe: [], allowSubscribe: [], allowPublish: [], fixedOptions: { "permission-mode": ["default", "acceptEdits", "auto", "plan"] } });
  const fatal = () => { throw new Error("fatal"); };
  const seat = new StructuredSeat(agent, transport, new StructuredPrompts(agent, transport, fatal), "thread-1", undefined, fatal, () => {}, () => {});
  seat.options.observe(mode);
  const change = (to: string): Promise<string> => seat.options.setOption("permission-mode", to).then(() => "confirmed", (error: Error) => error.message);
  const seen: Record<string, unknown> = {};
  asked = () => { seen.meanwhile = recorded().permissionMode; return {}; };
  seen.confirmed = [await change("acceptEdits"), recorded().permissionMode];
  check("a change that Claude Code confirms is recorded, and until then the record says Ask", JSON.stringify(seen) === JSON.stringify({ meanwhile: "default", confirmed: ["confirmed", "acceptEdits"] }), seen);
  asked = () => { throw new ClaudeControlRefused("no"); };
  const refused = [await change("auto"), recorded().permissionMode, mode];
  check("a change that Claude Code refuses leaves the mode it is in", JSON.stringify(refused) === JSON.stringify(["Claude Code refused the permission mode.", "acceptEdits", "acceptEdits"]), refused);
  asked = () => { mode = "auto"; throw new Error("Claude Code did not answer its control request in time."); };
  const unknown = [await change("auto"), recorded().permissionMode];
  check("after a change without an answer the record says Ask", JSON.stringify(unknown) === JSON.stringify(["Claude Code did not answer its control request in time.", "default"]), unknown);
  check("and the conversation it names is still the same", recorded().sessionId === SESSION, recorded());
} finally {
  rmSync(root, { recursive: true, force: true });
}
finish();
