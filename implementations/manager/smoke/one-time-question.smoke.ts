/**
 * A start that ends at a question its harness shows once is started once more, by itself. The Manager, its
 * terminal runtimes and the list of known questions are the shipped ones; the harness is a stand-in program
 * that draws the recorded rows. No broker. Run with: pnpm smoke:one-time-question
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTROL_PROTOCOL_VERSION, discardLaunchArtifacts, DEV_OWNER, mintLifecycleUid, principalKey, registry, writeLaunchArtifact, type Connector, type GoalRef, type LaunchOpts } from "@cotal-ai/core";
import { agentLifecycleSecretFilePaths } from "@cotal-ai/workspace";
import { claudeConnector } from "@cotal-ai/connector-claude-code";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { Manager } from "../src/manager.js";
import { CustodialPtyRuntime } from "../src/runtime/custodial-pty.js";
import { createRuntime } from "../src/runtime/index.js";
import type { SpawnHooks, SpawnOutcome, StartAgentOpts } from "../src/seat-types.js";

const root = mkdtempSync(join(tmpdir(), "one-time-")), agents = join(root, ".cotal", "agents"), state = join(root, "state"), space = "questions";
for (const dir of [agents, state]) mkdirSync(dir, { recursive: true });

// What Claude Code declares on a launch: its prompts and the questions Cotal knows.
const claude = claudeConnector.buildLaunch({ space, name: "claude", events: false });
discardLaunchArtifacts(claude.artifacts);
const question = claude.confirmBlockers!.find((blocker) => blocker.shownOnce)!;
const FAILED = `Cotal startup confirmation failed: ${question.reason}`;

/** The stand-in. It counts its question as asked when it shows it, in a file that outlives it as an account's state does. */
const program = join(root, "harness.mjs");
writeFileSync(program, `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const [state, seat, mode, launchFile] = process.argv.slice(2);
const note = (event, more = {}) => appendFileSync(state + "/" + seat + ".log", JSON.stringify({ event, pid: process.pid, at: Date.now(), launchFile, ...more }) + "\\n");
const asked = existsSync(state + "/" + seat + ".asked"), left = launchFile + ".left";
const join = () => { writeFileSync(state + "/" + seat + ".joined", String(process.pid)); note("joined"); };
const draw = (rows) => process.stdout.write("\\x1b[2J\\x1b[H" + rows.join("\\r\\n"));
let onKey = () => {};
const channels = () => { draw(["${claude.confirm}", "", "❯ I am using this for local development", "  Exit"]); onKey = () => { onKey = () => {}; draw(["? for shortcuts"]); if (mode === "slow") setTimeout(join, 1500); else join(); }; };
note("started", { clean: !existsSync(left) });
writeFileSync(left, "");
process.on("SIGTERM", () => { note("ended"); process.exit(0); });
process.stdin.setRawMode(true);
process.stdin.on("data", (data) => { note("key", { data: String(data) }); onKey(); });
if (mode === "joined" && !asked) join();
if (!asked || mode === "always" || mode === "answered") {
  writeFileSync(state + "/" + seat + ".asked", "");
  draw(["Auto will now compact near 400k tokens instead of 1M. Quality should stay the same for most tasks at lower usage and",
    "cost, especially on long sessions. You can change your model's compaction threshold at any time with /autocompact.", "", "❯ Apply (all models)", "  Apply (Opus 5 only)", "  Keep 500k", "", "enter to confirm · esc to close"]);
  if (mode === "answered" && asked) setTimeout(channels, 3000); // Its user chose in the terminal.
} else setTimeout(channels, 500);
`);
type Note = { event: string; pid: number; at: number; launchFile: string; clean?: boolean; data?: string };
const notes = (seat: string, event: string): Note[] => (existsSync(join(state, `${seat}.log`)) ? readFileSync(join(state, `${seat}.log`), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Note) : []).filter((note) => note.event === event);

const built = new Map<string, LaunchOpts[]>(), paths: string[] = [];
const connector = (name: string, more: Partial<Connector> = {}): Connector => ({
  kind: "connector", name, requires: ["node"], supportsResume: true, resumeTranscript: true, supportsTurnRelay: true, supportsPrompt: true, ...more,
  buildLaunch: (opts) => {
    built.set(opts.name, [...built.get(opts.name) ?? [], opts]);
    const artifacts: string[] = [], launchFile = writeLaunchArtifact(artifacts, "cotal-one-time-", "launch.json", "{}");
    paths.push(...artifacts);
    return { command: process.execPath, args: [program, state, opts.name, opts.name.split("-")[0]!, launchFile], env: { PATH: process.env.PATH! }, artifacts,
      control: { path: join(root, `${built.get(opts.name)!.length}.sock`), token: "t".repeat(43), version: CONTROL_PROTOCOL_VERSION },
      confirm: claude.confirm, confirmReady: claude.confirmReady, confirmBlockers: claude.confirmBlockers };
  },
} as Connector);
registry.register(connector("one-time"));
registry.register(connector("one-time-task", { onceNeedsConfirmed: "it needs a confirmed startup" }));

type Row = { name: string; id: string; lifecycleUid: string; handle: { status(): string; stop(o: { graceful: boolean }): void; waitForExit(): Promise<void> } };
type Inner = { agents: Map<string, Row>; stopAndTrack(a: unknown, cause: string): void };
const settled: string[] = [], opened: string[] = [];
let consumed = 0;
/** An unstarted Manager on `runtime`, whose roster is the seats that wrote their joined file. */
function managerOn(runtime: unknown): Manager & Inner {
  const manager = new Manager({ space, runtime: "pty", workspaceRoot: root }) as Manager & Inner;
  const listeners = new Set<() => void>();
  const roster = () => [...manager.agents.values()].flatMap((a) => {
    const file = join(state, `${a.name}.joined`);
    return existsSync(file) ? [{ card: { id: principalKey(DEV_OWNER, a.id).key, name: a.name }, status: "idle", lifecycleUid: a.lifecycleUid, ts: Math.floor(statSync(file).mtimeMs) }] : [];
  });
  setInterval(() => { for (const listener of listeners) listener(); }, 50).unref();
  Object.assign(manager, { managerInstanceId: mintLifecycleUid(), runtime,
    ep: { ref: () => ({ id: "questions-manager" }), on: (_: string, fn: () => void) => listeners.add(fn), off: (_: string, fn: () => void) => listeners.delete(fn), waitForPresenceSnapshot: async () => {}, getRoster: roster },
    transcripts: { peek: () => ({ path: join(root, "carried.jsonl"), sha256: "a".repeat(64), sourceHost: "elsewhere", stagedAt: 1 }), consume: () => { consumed++; } },
    settleOnceTurn: async (ref: GoalRef, reason: string) => { settled.push(`${ref.goalId} ${reason}`); }, openOnceDelivery: (ref: GoalRef) => { opened.push(ref.goalId); } });
  return manager;
}

let cells = 0, failed = 0;
const check = (name: string, ok: boolean, detail?: unknown): void => { cells++; console.log(`  ${ok ? "✓" : "✗ FAIL:"} ${name}${ok ? "" : ` ${JSON.stringify(detail)}`}`); if (!ok) failed++; };
const gone = (pid: number): boolean => { try { process.kill(pid, 0); return false; } catch { return true; } };
const until = async (test: () => boolean, ms: number): Promise<boolean> => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((done) => setTimeout(done, 25))) if (test()) return true; return test(); };
const start = async (manager: Manager, name: string, more: Partial<StartAgentOpts> = {}, hooks?: SpawnHooks) => {
  writeFileSync(join(agents, `${name}.md`), `---\nname: ${name}\n---\n`);
  const from = Date.now(), reply = await manager.startAgent({ name, agent: "one-time", events: false, ...more }, undefined, hooks);
  return { reply, ms: Date.now() - from, starts: notes(name, "started"), ends: notes(name, "ended"), keys: notes(name, "key") };
};

async function runtimeCells(where: string, manager: Manager & Inner): Promise<void> {
  const accepted: string[] = [], outcomes: SpawnOutcome[] = [];
  const once = await start(manager, `first-${where}`, {}, { onAccepted: ({ lifecycleUid }) => { accepted.push(lifecycleUid); }, onOutcome: (o) => { outcomes.push(o); return true; } });
  const row = manager.agents.get(`first-${where}`);
  check(`${where}: a start that meets the question once succeeds, with one answer`, once.reply.ok && outcomes.length === 1 && outcomes[0]!.kind === "succeeded", { ...once, outcomes });
  check(`${where}: it is the agent its caller was told about, in one row`, accepted.length === 1 && row?.lifecycleUid === accepted[0] && [...manager.agents.values()].filter((a) => a.name.startsWith(`first-${where}`)).length === 1, { accepted, row: row?.lifecycleUid });
  check(`${where}: the first process had ended before the second started`, once.starts.length === 2 && once.ends.length === 1 && once.ends[0]!.pid === once.starts[0]!.pid && once.ends[0]!.at <= once.starts[1]!.at && gone(once.starts[0]!.pid), once);
  check(`${where}: neither the first start nor the answer waits for the 15 seconds of the startup bound`, once.starts[1]!.at - once.starts[0]!.at < 8_000 && once.ms < 14_000, once);
  check(`${where}: the second start has files of its own`, built.get(`first-${where}`)!.length === 2 && once.starts[1]!.clean === true && once.starts[0]!.launchFile !== once.starts[1]!.launchFile, once.starts);
  check(`${where}: the files of the first are gone`, await until(() => !existsSync(once.starts[0]!.launchFile), 6_000), once.starts[0]);
  check(`${where}: the question got no key`, once.keys.length === 1 && once.keys[0]!.pid === once.starts[1]!.pid && once.keys[0]!.data === "\r", once.keys);
  const control = JSON.parse(readFileSync(agentLifecycleSecretFilePaths(root, space, `first-${where}`, accepted[0]!).control, "utf8")) as { control: { path: string } };
  check(`${where}: the control address kept for a later Manager is the second start's`, control.control.path === join(root, "2.sock"), control.control.path);

  const always = await start(manager, `always-${where}`);
  check(`${where}: a question on both starts fails with its reason`, !always.reply.ok && String(always.reply.error).includes(FAILED), always.reply);
  check(`${where}: after two starts, no key and no agent left`, always.starts.length === 2 && always.keys.length === 0 && always.starts.every((s) => gone(s.pid)) && !manager.agents.has(`always-${where}`), always);
  check(`${where}: the second start leaves the question for the whole startup bound`, always.ends[1]!.at - always.starts[1]!.at > 14_000, always);
}

async function rowCells(manager: Manager & Inner): Promise<void> {
  const answered = await start(manager, "answered-pty");
  check("a person can still answer on the second start", answered.reply.ok && answered.starts.length === 2 && answered.keys.length === 1, answered);

  const joined = await start(manager, "joined-pty");
  check("a seat that joined before the question is started again too, and ready when the second has joined", joined.reply.ok && joined.starts.length === 2 && notes("joined-pty", "joined").at(-1)?.pid === joined.starts[1]!.pid, joined);

  const resumed = await start(manager, "first-resumed", { resume: "11111111-1111-4111-8111-111111111111" });
  check("both starts take the conversation a start resumes", resumed.reply.ok && built.get("first-resumed")!.map((o) => o.resume).join() === Array(2).fill("11111111-1111-4111-8111-111111111111").join(), resumed);

  const carried = await start(manager, "first-carried", { resume: "11111111-1111-4111-8111-111111111111", resumeClaim: "c".repeat(43), resumeAgent: "one-time" });
  check("a carried conversation, used up by its first launch, is not started again", !carried.reply.ok && String(carried.reply.error).includes(FAILED) && carried.starts.length === 1 && consumed === 1, { ...carried, consumed });

  // The task of a once seat is cancelled when its seat ends, so the first end must not reach it.
  const ref: GoalRef = { endpoint: "manager", caller: { owner: DEV_OWNER, actor: "spawner", uid: mintLifecycleUid() }, goalId: "task" }, outcomes: SpawnOutcome[] = [];
  const task = await start(manager, "first-task", { agent: "one-time-task", prompt: "do it", once: { deadlineMs: undefined } }, { onOnce: async () => ({ ref }), onOutcome: (o) => { outcomes.push(o); return true; } });
  check("a once seat keeps its task over the second start", task.reply.ok && task.starts.length === 2 && settled.length === 0 && opened.join() === "task" && outcomes.length === 1, { ...task, settled, opened, outcomes });
  manager.agents.get("first-task")!.handle.stop({ graceful: false });
  check("and its exit ends that task once", await until(() => settled.length > 0, 10_000) && settled.length === 1, settled);

  const stopping = start(manager, "always-stopped");
  await until(() => notes("always-stopped", "started").length === 1 && manager.agents.has("always-stopped"), 10_000);
  manager.stopAndTrack(manager.agents.get("always-stopped"), "despawn");
  const stopped = await stopping;
  check("a seat its owner stops at the question is not started again", !stopped.reply.ok && /was stopped before it reported ready/.test(String(stopped.reply.error)) && stopped.starts.length === 1, stopped);

  const spawn = manager as unknown as { runtime: { spawn: (...args: unknown[]) => unknown } }, real = spawn.runtime.spawn;
  let calls = 0;
  spawn.runtime.spawn = function (this: unknown, ...args: unknown[]) {
    if (args[0] === "first-refused" && ++calls === 2) throw new Error("no terminal left");
    const handle = real.apply(this, args) as { waitForExit: () => Promise<void> };
    if (args[0] === "first-unproved") handle.waitForExit = async () => { throw new Error("it may still run"); };
    return handle;
  };
  for (const [name, why] of [["first-refused", "no terminal left"], ["first-unproved", "it may still run"]] as const) {
    const refused = await start(manager, name);
    check(`no second start runs, and the reason is the question's: ${why}`, !refused.reply.ok && String(refused.reply.error).includes(`${FAILED} Cotal could not start it again by itself: ${why}`)
      && refused.starts.length === 1 && !manager.agents.has(name), refused);
  }
}

const managers: (Manager & Inner)[] = [];
const on = (runtime: unknown): Manager & Inner => { const manager = managerOn(runtime); managers.push(manager); return manager; };
try {
  check("Claude Code's question about compaction is the one it shows once", claude.confirmBlockers!.filter((blocker) => blocker.shownOnce).map((blocker) => blocker.prompt).join() === "❯ Apply (all models)", claude.confirmBlockers);
  await Promise.all([runtimeCells("pty", on(createRuntime("pty", "questions"))), rowCells(on(createRuntime("pty", "questions"))),
    ...(process.platform === "linux" ? [runtimeCells("custody", on(new CustodialPtyRuntime(join(root, "seats"))))] : [])]);
} catch (error) {
  failed++;
  console.error(error);
} finally {
  const rows = managers.flatMap((manager) => [...manager.agents.values()]);
  for (const row of rows) row.handle.stop({ graceful: false });
  await Promise.all(rows.map((row) => row.handle.waitForExit?.().catch(() => {})));
  await until(() => paths.every((path) => !existsSync(path)), 10_000);
  for (const path of [...paths, root]) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
emitSentinel({ passed: cells - failed, failed });
process.exit(failed ? 1 : 0);
