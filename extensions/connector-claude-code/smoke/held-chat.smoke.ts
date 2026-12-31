/**
 * A conversation that an app runs Claude Code for (Orca, T3 Code, any Agent SDK host) stays held
 * while it has a Cotal connection or a pending request, with no model turn and nothing said to the
 * model. Orca stops an idle chat's process unless the chat has open background work, so the plugin's
 * hooks module keeps a silent hold running as a background command for that conversation: it starts
 * one when a bound `cotal_connect` connects or is left pending, and starts the next before Claude
 * Code's background limit ends the current one, so one is always running. Nothing is stopped by
 * TaskStop, and no turn end is blocked.
 *
 * The hooks module is driven through its real entry (`hooks/index.js`) on a stand-in `$` that runs
 * every registered handler in order, as Claude Code does, records each tool call and runs a fake
 * clock. The hold process is the shipped monitor run from source. What only Claude Code itself can
 * show (whether a background task's end tells the model anything) prints NOT REACHED.
 *
 * Run: tsx extensions/connector-claude-code/smoke/held-chat.smoke.ts
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { emitSentinel } from "@cotal-ai/smoke-kit";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "cotal-held-chat-"));
// Marks and sockets live in this user's private directories under the temp directory, so the suite
// gets its own, and so does every child it starts.
process.env.TMPDIR = scratch;
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_") && !k.startsWith("CLAUDE")));
childEnv.TMPDIR = scratch;

let passed = 0, failed = 0, unreached = 0;
const cell = async (name: string, run: () => boolean | "unreached" | Promise<boolean | "unreached">) => {
  let outcome: boolean | "unreached";
  try { outcome = await run(); } catch { outcome = false; }
  if (outcome === "unreached") { unreached++; console.log(`  NOT REACHED ${name}`); }
  else if (outcome) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}`); }
};

// ---- The stand-in Claude Code under the hooks module ----------------------------------------
// Each fixture loads its own copy of the hooks folder, so no module state carries from one block
// to the next.
type Handler = (api: unknown, event: Record<string, unknown>, next: Next) => unknown;
type Next = ((event: Record<string, unknown>) => Promise<unknown>) & { signal: AbortSignal; called?: boolean };
interface Timer { at: number; fn: () => void; cancelled: boolean }
interface Fixture {
  toolCalls: Array<Record<string, unknown>>;
  submitted: unknown[];
  appended: unknown[];
  /** Every program the module started, by the file it named. */
  programs: ReadonlySet<string>;
  now(): number;
  advance(ms: number): Promise<void>;
  fire(name: string, event?: Record<string, unknown>, core?: unknown): Promise<unknown>;
  bind(): void;
  /** What a `monitor.cjs --hold-needed` check answers: needed, not needed, an exit code of its own,
   *  or a throw, as a timed-out or unstartable check gives. */
  need(answer: boolean | number | "throw"): void;
  /** Whether the next hold starts are refused, as a hook's deny would. */
  refuseHolds(on: boolean): void;
  /** The `--hold-needed` checks the module ran. */
  checks(): number;
  /** Hold the next check open; the returned function answers it with `answer`. */
  slowCheck(): (answer: boolean) => Promise<void>;
  /** Whether a check is running and waiting on {@link slowCheck}'s answer. */
  checkWaiting(): boolean;
  /** Answer not needed with exit 1 but without the fixed word on stdout. */
  bareNo(on: boolean): void;
  /** What the module keeps in the session's `$.state`. */
  state(): Map<string, unknown>;
  /** Stall the first `$.state` read after the next hold check answers; the function lets it go. */
  stallAfterCheck(): () => Promise<void>;
  /** Hold the next hold start open; the function lets it return its task id. */
  slowHold(): () => Promise<void>;
  /** What `monitor.cjs --hold-host` answers: the host process, that it cannot tell, or a throw. */
  host(value: { pid: number; start: string } | "unreadable" | "throw"): void;
  /** Hold the next host probe open; the function lets it answer. */
  slowHost(): () => Promise<void>;
  /** Whether a host probe is waiting on {@link slowHost}. */
  hostWaiting(): boolean;
  /** Hold the next hold start open; the function lets it return its task, and the module's next
   *  state read then fails once, so that start rejects late. */
  failingHold(): () => Promise<void>;
  /** Fail the module's next `$.state` read once, or its next write once. */
  failState(kind: "read" | "write"): void;
  /** Fail the module's next read of the plugin's CLI record once. */
  failRecord(): void;
  /** How many hold starts were granted a task id: task-1 to task-<n>. Refused starts are not. */
  granted(): number;
  /** A hot reload of the hooks module: the old copy's timers end, a fresh copy is loaded and
   *  hooked, then the reload's `session.start` reaches it. */
  reload(): Promise<void>;
}
const SESSION = "held-session";
const CONNECTED = "Connected as held_chat.\nconnection_id: 0f6c2c7e-6f0e-4a55-9a4f-2d1f0a7c9b11\nPass this connection_id on connection-scoped cotal_* calls in this conversation.";
const PENDING = "Permission approval required. This conversation is not connected.\nThe person must open https://authority.example/approve/bbbbbbbbbbbbbbbbbbbbbbbbbb, review or edit the permissions, and choose Approve or Deny.";
const REFUSED = "the native conversation has not bound its lifecycle and transcript; no identity was requested";
const DISCONNECTED = "Disconnected 0f6c2c7e-6f0e-4a55-9a4f-2d1f0a7c9b11.";
const CONNECT = "mcp__plugin_cotal_cotal__cotal_connect";
const DISCONNECT = "mcp__plugin_cotal_cotal__cotal_disconnect";
const answer = (text: string) => ({ ref: "core", result: { content: [{ type: "text", text }] }, text });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
let loaded = 0;

async function fixture(env: Record<string, string>, chatNode?: string): Promise<Fixture> {
  const handlers: Array<{ event: string; matcher?: Record<string, unknown>; handler: Handler }> = [];
  const toolCalls: Array<Record<string, unknown>> = [];
  const submitted: unknown[] = [];
  const appended: unknown[] = [];
  const timers: Timer[] = [];
  let clock = 0;
  let bound = false;
  let taskSeq = 0;
  let needed: boolean | number | "throw" = true;
  let refusing = false;
  let checks = 0;
  let gate: Promise<boolean> | undefined;
  let waiting = false;
  let bare = false;
  const state = new Map<string, unknown>();
  let stallArmed: Promise<void> | undefined;
  let stallNext: Promise<void> | undefined;
  let holdGate: Promise<void> | undefined;
  let hostIdentity: { pid: number; start: string } | "unreadable" | "throw" = { pid: 4242, start: "4242-start" };
  let hostGate: Promise<void> | undefined;
  let hostWait = false;
  let failGate: Promise<void> | undefined;
  let stateFailsOnce = false;
  let writeFailsOnce = false;
  let recordFailsOnce = false;
  let reloads = 0;
  const programs = new Set<string>();
  const never = <T>() => new Promise<T>(() => {});
  const feed = { [Symbol.asyncIterator]() { return this; }, next: () => never<IteratorResult<unknown>>(), return: async () => ({ done: true, value: undefined }) };
  const api = {
    plugin: { root: "/cotal-plugin", name: "cotal" },
    env: { async get(name: string) { return env[name]; } },
    clock: {
      async sleep(ms: number) { await new Promise<void>((resolve) => timers.push({ at: clock + ms, fn: resolve, cancelled: false })); },
      after(ms: number, fn: () => void) { const t = { at: clock + ms, fn, cancelled: false }; timers.push(t); return { cancel() { t.cancelled = true; } }; },
    },
    fs: { async read(path: string) {
      if (path.endsWith("/dist/cli.json")) {
        if (recordFailsOnce) { recordFailsOnce = false; throw new Error("the CLI record could not be read"); }
        return JSON.stringify({ argv: ["/node", "/cotal"], ...(chatNode ? { node: chatNode } : {}) });
      }
      if (path.endsWith("/.mcp.json")) return JSON.stringify({ mcpServers: { cotal: { command: chatNode ?? "/node" } } });
      throw new Error(`no such file in the stand-in: ${path}`);
    } },
    process: {
      spawn({ argv }: { argv: string[] }) { programs.add(argv[0]!); return feed; },
      async run(argv: string[]) {
        programs.add(argv[0]!);
        if (argv.includes("--hold-needed")) {
          checks++;
          let reply: boolean | number | "throw" = needed;
          if (gate) {
            waiting = true;
            reply = await gate;
            waiting = false;
            gate = undefined;
          }
          const answer = reply;
          if (stallArmed) { stallNext = stallArmed; stallArmed = undefined; }
          if (answer === "throw") throw new Error("the check timed out");
          if (answer === true) return { exitCode: 0, stdout: "needed\n" };
          if (answer === false) return { exitCode: 1, stdout: bare ? "" : "not-needed\n" };
          return { exitCode: answer, stdout: "" };
        }
        if (argv.includes("--hold-host")) {
          if (hostGate) { const g = hostGate; hostGate = undefined; hostWait = true; await g; hostWait = false; }
          if (hostIdentity === "throw") throw new Error("the host probe could not start");
          return hostIdentity === "unreadable"
            ? { exitCode: 2, stdout: "" }
            : { exitCode: 0, stdout: `${JSON.stringify(hostIdentity)}\n` };
        }
        if (argv.includes("--native-binding")) return bound
          ? { exitCode: 0, stdout: JSON.stringify({ session_id: SESSION, transcript_path: `/sessions/${SESSION}.jsonl`, hook_event_name: "UserPromptSubmit" }) }
          : { exitCode: 1, stdout: "" };
        return { exitCode: 0, stdout: "" };
      },
    },
    prompt: { async submit(input: unknown) { submitted.push(input); return {}; } },
    session: {
      async id() { return SESSION; },
      async append(input: unknown) { appended.push(input); return { uuid: `row-${appended.length}`, message: (input as { message: unknown }).message }; },
      async version() { return { version: "2.1.330" }; },
      async messages() { return []; },
    },
    tool: { async call(input: Record<string, unknown>) {
      toolCalls.push(input);
      if (input.tool === "Bash" && input.run_in_background === true && refusing) return { deny: "refused by a hook" };
      if (input.tool === "Bash" && input.run_in_background === true && failGate) {
        const g = failGate;
        failGate = undefined;
        await g;
        stateFailsOnce = true;
        return { ref: "core", result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: `task-${++taskSeq}` }, text: "" };
      }
      if (input.tool === "Bash" && input.run_in_background === true) {
        const gate = holdGate;
        holdGate = undefined;
        if (gate) await gate;
        return { ref: "core", result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: `task-${++taskSeq}` }, text: "" };
      }
      return { ref: "core", result: {}, text: "" };
    } },
    state: {
      async get(ref: { plugin: string; key: string }) {
        if (stallNext) { const stall = stallNext; stallNext = undefined; await stall; }
        if (stateFailsOnce) { stateFailsOnce = false; throw new Error("the state read failed"); }
        const key = `${ref.plugin}:${ref.key}`;
        return state.has(key) ? { value: state.get(key), version: 1 } : { value: undefined, version: 0 };
      },
      async set(ref: { plugin: string; key: string }, value: unknown) {
        if (writeFailsOnce) { writeFailsOnce = false; throw new Error("the state write failed"); }
        assert(value !== undefined, "state.set takes no undefined");
        state.set(`${ref.plugin}:${ref.key}`, JSON.parse(JSON.stringify(value)));
        return { isSet: true, version: 1 };
      },
    },
    command: { async list() { return []; }, async run() {} },
    turn: { async abort() {} },
    ui: { log() {}, invalidate() {}, resolve() { return {}; } },
  };
  // A fresh copy of the hooks folder per fixture: a query on the entry alone reloads only the entry,
  // and the modules it imports, hold.js among them, would keep one block's state into the next.
  const fixtureCopy = join(scratch, `fixture-${++loaded}`, "hooks");
  cpSync(fileURLToPath(new URL("../hooks", import.meta.url)), fixtureCopy, { recursive: true });
  const url = pathToFileURL(join(fixtureCopy, "index.js"));
  type Register = { register(on: (event: string, a: unknown, b?: unknown) => void): void };
  const collect = (into: typeof handlers) => (event: string, a: unknown, b?: unknown) => into.push(b === undefined
    ? { event, handler: a as Handler }
    : { event, matcher: a as Record<string, unknown>, handler: b as Handler });
  const { register } = await import(url.href) as Register;
  register(collect(handlers));
  const matches = (matcher: Record<string, unknown> | undefined, e: Record<string, unknown>) =>
    !matcher || Object.entries(matcher).every(([key, want]) => want instanceof RegExp ? typeof e[key] === "string" && want.test(e[key] as string) : e[key] === want);
  const fire = async (name: string, event: Record<string, unknown> = {}, core: unknown = event) => {
    const chain = handlers.filter((h) => h.event === name && matches(h.matcher, event));
    const controller = new AbortController();
    const run = (i: number, e: Record<string, unknown>): Promise<unknown> => {
      if (i >= chain.length) return Promise.resolve(core);
      const next = Object.assign((n: Record<string, unknown>) => run(i + 1, n), { signal: controller.signal });
      return Promise.resolve(chain[i]!.handler(api, e, next));
    };
    const result = await run(0, event);
    for (let n = 0; n < 20; n++) await tick();
    return result;
  };
  const advance = async (ms: number) => {
    const end = clock + ms;
    for (;;) {
      const due = timers.filter((t) => !t.cancelled && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      clock = due.at;
      due.cancelled = true;
      due.fn();
      for (let n = 0; n < 20; n++) await tick();
    }
    clock = end;
    for (let n = 0; n < 20; n++) await tick();
  };
  return { toolCalls, submitted, appended, programs, now: () => clock, advance, fire, bind: () => { bound = true; },
    need: (answer) => { needed = answer; },
    slowCheck() {
      let settle!: (value: boolean) => void;
      gate = new Promise<boolean>((resolve) => { settle = resolve; });
      return async (value) => { settle(value); for (let n = 0; n < 40; n++) await tick(); };
    },
    checkWaiting: () => waiting,
    bareNo: (on) => { bare = on; }, refuseHolds: (on) => { refusing = on; }, checks: () => checks,
    state: () => state,
    stallAfterCheck() {
      let go!: () => void;
      stallArmed = new Promise<void>((resolve) => { go = resolve; });
      return async () => { go(); for (let n = 0; n < 60; n++) await tick(); };
    },
    slowHold() {
      let go!: () => void;
      holdGate = new Promise<void>((resolve) => { go = resolve; });
      return async () => { go(); for (let n = 0; n < 60; n++) await tick(); };
    },
    host: (value) => { hostIdentity = value; },
    failState: (kind) => { if (kind === "read") stateFailsOnce = true; else writeFailsOnce = true; },
    failRecord: () => { recordFailsOnce = true; },
    granted: () => taskSeq,
    slowHost() {
      let go!: () => void;
      hostGate = new Promise<void>((resolve) => { go = resolve; });
      return async () => { go(); for (let n = 0; n < 60; n++) await tick(); };
    },
    hostWaiting: () => hostWait,
    failingHold() {
      let go!: () => void;
      failGate = new Promise<void>((resolve) => { go = resolve; });
      return async () => { go(); for (let n = 0; n < 60; n++) await tick(); };
    },
    async reload() {
      // A reload evaluates the module afresh: a copy of the hooks folder at a new path gives a fresh
      // module graph, so no module state of the old copy carries over, as in Claude Code.
      for (const t of timers) t.cancelled = true;
      const copy = join(scratch, `reload-${loaded}-${++reloads}`, "hooks");
      cpSync(fileURLToPath(new URL("../hooks", import.meta.url)), copy, { recursive: true });
      handlers.length = 0;
      (await import(pathToFileURL(join(copy, "index.js")).href) as Register).register(collect(handlers));
      await fire("session.start");
    } };
}

const ORCA = { CLAUDE_CODE_ENTRYPOINT: "orca", CLAUDE_AGENT_SDK_VERSION: "0.3.319" };
const holds = (f: Fixture) => f.toolCalls.filter((c) => c.tool === "Bash" && c.run_in_background === true &&
  typeof c.command === "string" && c.command.includes("monitor.cjs") && c.command.includes(`--hold ${SESSION}`));
const stops = (f: Fixture) => f.toolCalls.filter((c) => c.tool === "TaskStop");
const stopped = (f: Fixture, task: string) => stops(f).some((c) => c.task_id === task);
// The task ids the stand-in hands out, in start order: task-1, task-2, ...
const task = (n: number) => `task-${n}`;
const connect = async (f: Fixture, text: string, extra: Record<string, unknown> = {}) => {
  await f.fire("session.start");
  f.bind();
  await f.fire("tool.call", { tool: CONNECT, tool_use_id: "connect-1", ...extra }, answer(text));
};
// Each hold runs from its start until the timeout it was started with.
const held = (f: Fixture, starts: number[], at: number) =>
  holds(f).some((h, i) => starts[i]! <= at && at < starts[i]! + Number(h.timeout));

const KEEP_ALIVE = /--hold|hold ended|run it again|run_in_background|stay reachable|keep(?:s)? (?:the session|it) running/i;

console.log("held-chat.smoke:");
try {
  // ---- A: the hooks module owns the hold ---------------------------------------------------
  {
    const f = await fixture(ORCA);
    await connect(f, CONNECTED);
    await cell("under an app host, a bound connect that connects starts one silent background hold for this conversation",
      () => holds(f).length === 1);
    await cell("  started with a background limit Claude Code accepts",
      () => { const t = Number(holds(f)[0]?.timeout); return Number.isFinite(t) && t > 0 && t <= 7_200_000; });
    await cell("  and nothing is submitted or appended to the conversation for it",
      () => f.submitted.length === 0 && f.appended.length === 0);
    await cell("  on the CLI's Node, as every other helper", () => String(holds(f)[0]?.command).startsWith("'/node' ") && [...f.programs].join() === "/node");
    await f.fire("session.end", { reason: "other" });
  }
  {
    const f = await fixture(ORCA);
    await connect(f, CONNECTED);
    const starts: number[] = holds(f).map(() => f.now());
    let seen = holds(f).length;
    const limit = Number(holds(f)[0]?.timeout) || 7_200_000;
    let always = seen > 0;
    // Three background limits, walked in one-minute steps: some hold is running at every step.
    for (let t = 0; t < 3 * limit; t += 60_000) {
      await f.advance(60_000);
      for (; seen < holds(f).length; seen++) starts.push(f.now());
      if (!held(f, starts, f.now())) always = false;
    }
    await cell("the next hold starts before Claude Code's limit ends the current one, so one runs for three limits in a row",
      () => always && holds(f).length >= 3);
    await cell("  each renewal stops the hold it replaces with TaskStop, by its task id", () =>
      holds(f).length >= 3 && Array.from({ length: holds(f).length - 1 }, (_, i) => stopped(f, task(i + 1))).every(Boolean));
    await cell("  and never stops the hold that is running now", () => !stopped(f, task(f.granted())));
    await cell("  and nothing is submitted or appended to the conversation across all three", () => f.submitted.length === 0 && f.appended.length === 0);
    await f.fire("session.end", { reason: "other" });
  }
  {
    const f = await fixture(ORCA, "/chat-node");
    await connect(f, CONNECTED);
    await cell("with a separate chat Node, the hold and every other helper run on it",
      () => String(holds(f)[0]?.command).startsWith("'/chat-node' ") && [...f.programs].join() === "/chat-node");
    await f.fire("session.end", { reason: "other" });
  }
  {
    const f = await fixture(ORCA);
    await connect(f, PENDING);
    await cell("a bound connect left pending for the person's approval starts a hold too", () => holds(f).length === 1);
    await f.fire("session.end", { reason: "other" });
  }
  {
    const f = await fixture(ORCA);
    await connect(f, REFUSED);
    await f.advance(3 * 7_200_000);
    await cell("a refused connect starts no hold", () => holds(f).length === 0);
    await f.fire("session.end", { reason: "other" });
  }
  {
    const f = await fixture({ CLAUDE_CODE_ENTRYPOINT: "cli" });
    await connect(f, CONNECTED);
    await f.advance(3 * 7_200_000);
    await cell("in Claude Code's own terminal a connect starts no hold", () => holds(f).length === 0);
    await f.fire("session.end", { reason: "other" });
  }
  {
    const f = await fixture(ORCA);
    await connect(f, CONNECTED, { agentId: "child" });
    await f.advance(3 * 7_200_000);
    await cell("a subagent's connect starts no hold", () => holds(f).length === 0);
    await f.fire("session.end", { reason: "other" });
  }
  {
    const f = await fixture(ORCA);
    await connect(f, CONNECTED);
    const before = holds(f).length;
    await f.fire("tool.call", { tool: DISCONNECT, tool_use_id: "disconnect-1" }, answer(DISCONNECTED));
    await f.advance(3 * 7_200_000);
    await cell("after cotal_disconnect no further hold is started", () => before === 1 && holds(f).length === before);
    await cell("  and the running hold is stopped with TaskStop", () => stopped(f, task(1)));
    await f.fire("session.end", { reason: "other" });
  }
  {
    const f = await fixture(ORCA);
    await connect(f, CONNECTED);
    const before = holds(f).length;
    await f.fire("session.end", { reason: "other" });
    await f.advance(3 * 7_200_000);
    await cell("after the session ends no further hold is started", () => before === 1 && holds(f).length === before);
    await cell("  and the running hold is stopped with TaskStop", () => stopped(f, task(1)));
  }
  {
    // While a retried start is outstanding, a needed answer and a connect while held arm nothing more.
    const f = await fixture(ORCA);
    await connect(f, CONNECTED);
    await f.advance(7_200_000 - 10 * 60_000 - 1_000);
    f.failRecord();
    await f.advance(2_000);
    const letGo = f.slowHold();
    await f.advance(60_000);
    const outstanding = holds(f).length;
    f.need(true);
    await f.advance(5 * 60_000);
    await f.fire("tool.call", { tool: CONNECT, tool_use_id: "connect-again" }, answer(CONNECTED));
    await f.advance(2 * 60_000);
    const during = holds(f).length;
    await letGo();
    await f.advance(60_000);
    await cell("while a retried start is outstanding, a needed answer and a connect while held start no second hold", () =>
      during === outstanding && f.granted() === 2 && (f.state().get("cotal:hold") as { task?: string }).task === task(2) &&
      stopped(f, task(1)) && !stopped(f, task(2)));
    await f.advance(7_200_000 - 10 * 60_000 - 60_000);
    await cell("  and exactly one renewal is armed after it, so the next hold starts once", () => f.granted() === 3 && holds(f).length === outstanding + 1);
    await f.fire("session.end", { reason: "other" });
  }
  {
    // The first hold after a connect is refused: tried again a minute later, not ten.
    const f = await fixture(ORCA);
    f.refuseHolds(true);
    await connect(f, CONNECTED);
    f.refuseHolds(false);
    await f.advance(61_000);
    await cell("a refused first hold is tried again a minute later and holds the conversation then", () =>
      holds(f).length === 2 && f.granted() === 1 && (f.state().get("cotal:hold") as { task?: string }).task === task(1) && !stopped(f, task(1)));
    await f.fire("session.end", { reason: "other" });
  }
  for (const [label, fail] of [["its state read", (f: Fixture) => f.failState("read")], ["its CLI record lookup", (f: Fixture) => f.failRecord()]] as const) {
    // A renewal that throws, rather than being refused, must not end renewal.
    const f = await fixture(ORCA);
    await connect(f, CONNECTED);
    await f.advance(7_200_000 - 10 * 60_000 - 1_000);
    fail(f);
    await f.advance(9 * 60_000);
    const before = f.now() < 7_200_000;
    await cell(`a renewal whose ${label} throws is tried again, and a new hold runs before the old one's limit`, () =>
      before && f.granted() === 2 && stopped(f, task(1)) && (f.state().get("cotal:hold") as { task?: string }).task === task(2) && !stopped(f, task(2)));
    await f.advance(2 * 7_200_000);
    await cell("  and renewal goes on for two more limits", () => f.granted() >= 4 &&
      (f.state().get("cotal:hold") as { task?: string }).task === task(f.granted()) && !stopped(f, task(f.granted())));
    await f.fire("session.end", { reason: "other" });
  }
  {
    // A renewal that throws and is not tried again by its own timer: a needed check, or a connect
    // while held, still re-arms it.
    for (const [label, rearm] of [
      ["a later needed answer", async (f: Fixture) => { f.need(true); await f.advance(5 * 60_000); }],
      ["a connect while held", async (f: Fixture) => { await f.fire("tool.call", { tool: CONNECT, tool_use_id: "connect-again" }, answer(CONNECTED)); await f.advance(2 * 60_000); }],
    ] as const) {
      const f = await fixture(ORCA);
      await connect(f, CONNECTED);
      await f.advance(7_200_000 - 10 * 60_000 - 1_000);
      f.failRecord();
      await f.advance(2_000);
      await rearm(f);
      await cell(`after a renewal that throws, ${label} can still re-arm it`, () => f.granted() === 2 && stopped(f, task(1)) &&
        (f.state().get("cotal:hold") as { task?: string }).task === task(2) && !stopped(f, task(2)));
      await f.fire("session.end", { reason: "other" });
    }
  }
  {
    const f = await fixture(ORCA);
    await connect(f, CONNECTED);
    f.refuseHolds(true);
    // Up to the renewal, then two minutes past it with every new start refused.
    await f.advance(7_200_000 - 10 * 60_000 + 2 * 60_000);
    await cell("a refused renewal keeps the running hold", () => !stopped(f, task(1)));
    await cell("  and is tried again within a minute, not at the next renewal", () => holds(f).length >= 3);
    f.refuseHolds(false);
    // Refusal lifted at minute 112: the next try must still come before the old hold's limit at 120.
    await f.advance(60_000);
    await cell("  and once a start succeeds before the old hold's limit, the old hold is stopped", () => stopped(f, task(1)));
    await cell("  with a new hold running before that limit", () => f.now() < 7_200_000 && f.granted() === 2 &&
      (f.state().get("cotal:hold") as { task?: string }).task === task(2) && !stopped(f, task(2)));
    await f.fire("session.end", { reason: "other" });
  }
  {
    // Refused through the old hold's limit: once that hold has ended at its limit, which costs one
    // turn, retries space out, and the next one that succeeds holds again.
    const f = await fixture(ORCA);
    await connect(f, CONNECTED);
    f.refuseHolds(true);
    await f.advance(7_200_000 + 60_000);
    const tries = holds(f).length - 1;
    await cell("a renewal refused until the old hold's limit is retried every minute until that limit", () => tries >= 9 && !stopped(f, task(1)));
    await f.advance(30 * 60_000);
    const later = holds(f).length - 1 - tries;
    await cell("  and after it, at most once every ten minutes", () => later >= 1 && later <= 4);
    f.refuseHolds(false);
    await f.advance(11 * 60_000);
    await cell("  and the next try that succeeds holds the conversation again", () =>
      f.granted() === 2 && (f.state().get("cotal:hold") as { held: boolean; task?: string }).task === task(2) && !stopped(f, task(2)));
    await f.fire("session.end", { reason: "other" });
  }
  for (const [label, answer] of [["a check that times out", "throw"], ["a check that could not read the marks", 2]] as const) {
    const f = await fixture(ORCA);
    await connect(f, CONNECTED);
    f.need(answer);
    await f.advance(16 * 60_000);
    await cell(`${label} keeps the hold, and the next check asks again`, () => f.checks() >= 2 && !stopped(f, task(1)));
    f.need(false);
    await f.advance(6 * 60_000);
    await cell("  and a later answer of not needed stops it", () => stopped(f, task(1)));
    await f.fire("session.end", { reason: "other" });
  }
  {
    const f = await fixture(ORCA);
    await connect(f, CONNECTED);
    f.need(false);
    f.bareNo(true);
    await f.advance(16 * 60_000);
    await cell("a check that exits 1 without the fixed not-needed word keeps the hold", () => f.checks() >= 2 && !stopped(f, task(1)));
    await f.fire("session.end", { reason: "other" });
  }
  {
    // A check that starts while the request is pending and answers after the connection opened.
    const f = await fixture(ORCA);
    await connect(f, PENDING);
    const finishCheck = f.slowCheck();
    await f.advance(5 * 60_000);
    const entered = f.checks() === 1 && f.checkWaiting();
    await f.fire("tool.call", { tool: CONNECT, tool_use_id: "connect-2" }, answer(CONNECTED));
    const spanned = f.checkWaiting();
    await finishCheck(false);
    await cell("a not-needed answer to a check that began before the connection opened is ignored", () =>
      entered && spanned && !f.checkWaiting() && !stopped(f, task(1)));
    await f.fire("session.end", { reason: "other" });
  }
  {
    // A check that starts before a disconnect and answers after the reconnect.
    const f = await fixture(ORCA);
    await connect(f, CONNECTED);
    const finishCheck = f.slowCheck();
    await f.advance(5 * 60_000);
    const entered = f.checks() === 1 && f.checkWaiting();
    await f.fire("tool.call", { tool: DISCONNECT, tool_use_id: "disconnect-1" }, answer(DISCONNECTED));
    await f.fire("tool.call", { tool: CONNECT, tool_use_id: "connect-2" }, answer(CONNECTED));
    const spanned = f.checkWaiting();
    const running = task(f.granted());
    await finishCheck(false);
    await cell("a not-needed answer to a check that began before a disconnect and reconnect is ignored", () =>
      entered && spanned && !f.checkWaiting() && holds(f).length === 2 && stopped(f, task(1)) && !stopped(f, running));
    await f.fire("session.end", { reason: "other" });
  }
  {
    // A not-needed answer whose final state read stalls across a disconnect and reconnect.
    const f = await fixture(ORCA);
    await connect(f, CONNECTED);
    const letGo = f.stallAfterCheck();
    f.need(false);
    await f.advance(5 * 60_000);
    const answered = f.checks() === 1;
    f.need(true);
    const transitions = (async () => {
      await f.fire("tool.call", { tool: DISCONNECT, tool_use_id: "disconnect-1" }, answer(DISCONNECTED));
      await f.fire("tool.call", { tool: CONNECT, tool_use_id: "connect-2" }, answer(CONNECTED));
    })();
    for (let n = 0; n < 60; n++) await tick();
    await letGo();
    await transitions;
    for (let n = 0; n < 60; n++) await tick();
    const newest = task(f.granted());
    await cell("a not-needed answer whose final state read stalls across a reconnect does not stop the new hold", () =>
      answered && holds(f).length === 2 && stopped(f, task(1)) && !stopped(f, newest) &&
      (f.state().get("cotal:hold") as { held: boolean; task?: string }).held === true &&
      (f.state().get("cotal:hold") as { task?: string }).task === newest);
    await f.fire("session.end", { reason: "other" });
  }
  {
    // A hold start whose result arrives after a disconnect and reconnect.
    const f = await fixture(ORCA);
    const letGo = f.slowHold();
    await connect(f, CONNECTED);
    await f.fire("tool.call", { tool: DISCONNECT, tool_use_id: "disconnect-1" }, answer(DISCONNECTED));
    await f.fire("tool.call", { tool: CONNECT, tool_use_id: "connect-2" }, answer(CONNECTED));
    const current = (f.state().get("cotal:hold") as { task?: string }).task;
    await letGo();
    const late = task(2);
    await cell("a hold start that returns after a disconnect and reconnect is stopped itself and never adopted", () =>
      current === task(1) && stopped(f, late) && (f.state().get("cotal:hold") as { task?: string }).task === task(1));
    await cell("  and the new attempt's hold is untouched", () => !stopped(f, task(1)));
    await f.fire("session.end", { reason: "other" });
  }
  {
    // A connect result while already held re-arms the check from that result.
    const f = await fixture(ORCA);
    await connect(f, PENDING);
    await f.advance(4 * 60_000);
    await f.fire("tool.call", { tool: CONNECT, tool_use_id: "connect-2" }, answer(CONNECTED));
    await f.advance(2 * 60_000);
    const early = f.checks();
    await f.advance(4 * 60_000);
    await cell("a connection that opens while held re-arms the check from that moment, with no second hold", () =>
      early === 0 && f.checks() >= 1 && holds(f).length === 1);
    await f.fire("session.end", { reason: "other" });
  }
  {
    // State another session left behind is not this session's: nothing is stopped or started for it.
    const f = await fixture(ORCA);
    f.state().set("cotal:hold", { held: true, session: "another-session", task: "another-task" });
    await f.fire("session.start", { source: "resume" });
    await f.advance(3 * 7_200_000);
    await f.fire("session.end", { reason: "other" });
    await cell("a hold recorded for another session is never stopped, renewed or checked here", () =>
      !stopped(f, "another-task") && holds(f).length === 0 && f.checks() === 0);
  }
  {
    // A request denied or expired, or a server that ended, leaves no tool result: the module checks.
    const f = await fixture(ORCA);
    await connect(f, PENDING);
    f.need(false);
    await f.advance(6 * 60_000);
    await cell("a hold whose conversation no longer holds a connection or request is stopped within six minutes", () =>
      f.checks() > 0 && stopped(f, task(1)));
    const after = holds(f).length;
    await f.advance(3 * 7_200_000);
    await cell("  and no further hold is started for it", () => holds(f).length === after);
    await f.fire("session.end", { reason: "other" });
  }

  // ---- A: a hot reload of the plugin's code ------------------------------------------------
  {
    const f = await fixture(ORCA);
    await connect(f, CONNECTED);
    const kept = [...f.state().values()];
    await cell("the session's state keeps only whether the conversation is held, for which session and attempt, the host process and the running hold's task id", () =>
      kept.length === 1 && Object.keys(kept[0] as object).sort().join() === "attempt,held,host,session,task" &&
      (kept[0] as { held: boolean }).held === true && (kept[0] as { session: string }).session === SESSION && (kept[0] as { task: string }).task === task(1));
    await f.reload();
    const starts: number[] = [0];
    let seen = holds(f).length;
    for (; starts.length < seen;) starts.push(f.now());
    let always = true;
    for (let t = 0; t < 2 * 7_200_000; t += 60_000) {
      await f.advance(60_000);
      for (; seen < holds(f).length; seen++) starts.push(f.now());
      if (!held(f, starts, f.now())) always = false;
    }
    await cell("after a hot reload of the hooks module, the hold is renewed for two more limits", () => always && holds(f).length >= 3);
    await cell("  and every hold it replaced is stopped with TaskStop", () =>
      Array.from({ length: holds(f).length - 1 }, (_, i) => stopped(f, task(i + 1))).every(Boolean));
    await f.fire("tool.call", { tool: DISCONNECT, tool_use_id: "disconnect-reloaded" }, answer(DISCONNECTED));
    await cell("  and a disconnect after it stops the running hold and clears the state", () =>
      stopped(f, task(f.granted())) && [...f.state().values()].length === 1 && !("task" in ([...f.state().values()][0] as object)) &&
      ([...f.state().values()][0] as { held: boolean }).held === false);
    await f.fire("session.end", { reason: "other" });
  }
  await cell("a hot reload inside a real Claude Code keeps the hold (the stand-in loads a fresh copy of the hooks folder)", () => "unreached");

  // ---- A: a new process that finds this session's state from an earlier one ------------------
  for (const [label, answer, starts] of [
    ["a check answering needed starts a hold", true, true],
    ["a check answering not-needed starts nothing and clears the state", false, false],
    ["a check giving no answer starts nothing and keeps the state for the next check", "throw", false],
  ] as const) {
    // A reopened conversation's new process, if the host brings the session's state back: it holds
    // no connection until its own cotal_connect, so the state alone must not start a hold.
    const f = await fixture(ORCA);
    f.state().set("cotal:hold", { held: true, session: SESSION, attempt: 1, host: { pid: 4242, start: "4242-start" }, task: "earlier-task" });
    f.need(answer);
    await f.fire("session.start", { source: "resume" });
    const after = f.state().get("cotal:hold") as { held: boolean };
    await cell(`a start in the same host process that finds this session's held state asks the check first: ${label}`, () =>
      f.checks() >= 1 && (starts ? holds(f).length === 1 : holds(f).length === 0) &&
      (answer === false ? after.held === false : answer === "throw" ? after.held === true : true));
    await f.fire("session.end", { reason: "other" });
  }
  for (const [label, current] of [["another host process", { pid: 5151, start: "5151-start" }], ["a host process it cannot read", "unreadable"]] as const) {
    // State brought back to a new process: its stored task is not this process's to stop.
    const f = await fixture(ORCA);
    f.state().set("cotal:hold", { held: true, session: SESSION, attempt: 1, host: { pid: 4242, start: "4242-start" }, task: "earlier-task" });
    f.host(current);
    await f.fire("session.start", { source: "resume" });
    await f.advance(3 * 7_200_000);
    const after = f.state().get("cotal:hold") as { held: boolean };
    await cell(`held state recorded by ${label} starts nothing, stops nothing and is cleared`, () =>
      holds(f).length === 0 && stops(f).length === 0 && f.checks() === 0 && after.held === false);
    await f.fire("session.end", { reason: "other" });
  }

  {
    // A reload in the same host process whose first check had no answer: a later needed re-arms it.
    const f = await fixture(ORCA);
    f.state().set("cotal:hold", { held: true, session: SESSION, attempt: 1, host: { pid: 4242, start: "4242-start" }, task: "earlier-task" });
    f.need("throw");
    await f.fire("session.start", { source: "resume" });
    const none = holds(f).length === 0;
    f.need(true);
    await f.advance(6 * 60_000);
    const starts: number[] = holds(f).map(() => f.now());
    let seen = holds(f).length;
    let always = seen > 0;
    // Past the original hold's limit and one more.
    for (let t = 0; t < 2 * 7_200_000; t += 60_000) {
      await f.advance(60_000);
      for (; seen < holds(f).length; seen++) starts.push(f.now());
      if (!held(f, starts, f.now())) always = false;
    }
    await cell("after a same-process reload whose first check had no answer, a later needed answer re-arms the hold past the old limit", () =>
      none && always && holds(f).length >= 2);
    await f.fire("session.end", { reason: "other" });
  }
  for (const [label, answer] of [["a not-needed answer", false], ["a needed answer", true], ["no answer, then the session's end", "throw"]] as const) {
    // A new process: the earlier process's task is never this one's to stop.
    const f = await fixture(ORCA);
    f.state().set("cotal:hold", { held: true, session: SESSION, attempt: 1, host: { pid: 4242, start: "4242-start" }, task: "earlier-process-task" });
    f.host({ pid: 5151, start: "5151-start" });
    f.need(answer);
    await f.fire("session.start", { source: "resume" });
    await f.advance(3 * 7_200_000);
    await f.fire("session.end", { reason: "other" });
    await cell(`a new process that inherits held state never stops the earlier process's task: ${label}`, () =>
      !stopped(f, "earlier-process-task"));
  }

  // ---- A: a host probe crossed by other transitions -----------------------------------------
  const inherited = () => ({ held: true, session: SESSION, attempt: 1, host: { pid: 4242, start: "4242-start" }, task: "earlier-process-task" });
  for (const [label, current] of [["a stalled host probe", { pid: 5151, start: "5151-start" }], ["a host probe that throws", "throw"], ["a host probe that cannot tell", "unreadable"]] as const) {
    {
      // The session ends while the probe is out.
      const f = await fixture(ORCA);
      f.state().set("cotal:hold", inherited());
      f.host(current);
      const letGo = f.slowHost();
      const resumed = f.fire("session.start", { source: "resume" });
      for (let n = 0; n < 60; n++) await tick();
      const waited = f.hostWaiting();
      const ended = f.fire("session.end", { reason: "other" });
      for (let n = 0; n < 60; n++) await tick();
      const before = stops(f).length;
      await letGo();
      await resumed;
      await ended;
      await cell(`${label}, crossed by the session's end, never stops the inherited task`, () =>
        waited && before === 0 && !stopped(f, "earlier-process-task") && holds(f).length === 0 &&
        (f.state().get("cotal:hold") as { held: boolean }).held === false);
    }
    {
      // A connect is accepted while the probe is out.
      const f = await fixture(ORCA);
      f.state().set("cotal:hold", inherited());
      f.host(current);
      f.bind();
      const letGo = f.slowHost();
      const resumed = f.fire("session.start", { source: "resume" });
      for (let n = 0; n < 60; n++) await tick();
      const waited = f.hostWaiting();
      const connected = f.fire("tool.call", { tool: CONNECT, tool_use_id: "connect-new" }, answer(CONNECTED));
      for (let n = 0; n < 60; n++) await tick();
      const early = holds(f).length;
      await letGo();
      await resumed;
      await connected;
      for (let n = 0; n < 60; n++) await tick();
      const after = f.state().get("cotal:hold") as { held: boolean; attempt: number; task?: string };
      await f.advance(3 * 7_200_000);
      await cell(`${label}, crossed by a connect, gives the new attempt its own hold and never schedules the inherited one`, () =>
        waited && early === 0 && after.held === true && after.attempt === 2 && after.task === task(1) &&
        !stopped(f, "earlier-process-task") && holds(f).length >= 3);
      await f.fire("session.end", { reason: "other" });
    }
  }
  for (const kind of ["read", "write"] as const) {
    // The takeover's first state read, or its clearing write, fails once.
    for (const then of ["the session's end", "a connect"] as const) {
      const f = await fixture(ORCA);
      f.state().set("cotal:hold", inherited());
      f.host({ pid: 5151, start: "5151-start" });
      f.bind();
      f.failState(kind);
      await f.fire("session.start", { source: "resume" });
      if (then === "a connect") {
        await f.fire("tool.call", { tool: CONNECT, tool_use_id: "connect-new" }, answer(CONNECTED));
        await f.advance(3 * 7_200_000);
      }
      await f.fire("session.end", { reason: "other" });
      const after = f.state().get("cotal:hold") as { task?: string };
      await cell(`a takeover whose ${kind === "read" ? "first state read" : "clearing write"} fails once, then ${then}, never stops or reuses the inherited task`, () =>
        !stopped(f, "earlier-process-task") && after.task !== "earlier-process-task" &&
        (then === "a connect" ? f.granted() >= 3 && stopped(f, task(f.granted())) : holds(f).length === 0));
    }
  }
  {
    // A start that fails late for an attempt that has since been replaced.
    const f = await fixture(ORCA);
    const fail = f.failingHold();
    await connect(f, CONNECTED);
    await f.fire("tool.call", { tool: DISCONNECT, tool_use_id: "disconnect-1" }, answer(DISCONNECTED));
    await f.fire("tool.call", { tool: CONNECT, tool_use_id: "connect-2" }, answer(CONNECTED));
    const newest = (f.state().get("cotal:hold") as { task?: string }).task;
    await fail();
    const after = f.state().get("cotal:hold") as { held: boolean; task?: string };
    await cell("a start that fails late for an old attempt leaves the newer attempt's hold held and running", () =>
      newest === task(1) && after.held === true && after.task === newest && !stopped(f, newest));
    await cell("  and the late start's own task is stopped", () => stopped(f, task(2)));
    await f.fire("session.end", { reason: "other" });
  }

  // ---- E: compaction, clear and resume (pins) -----------------------------------------------
  {
    const f = await fixture(ORCA);
    await connect(f, CONNECTED);
    // A compaction starts the session again in the same process, with no session end.
    await f.fire("session.start", { source: "compact" });
    const starts: number[] = [0];
    let seen = holds(f).length;
    let always = seen > 0;
    for (let t = 0; t < 2 * 7_200_000; t += 60_000) {
      await f.advance(60_000);
      for (; seen < holds(f).length; seen++) starts.push(f.now());
      if (!held(f, starts, f.now())) always = false;
    }
    await cell("a compaction keeps the hold running and renewed, with no new connect", () => always);
    await cell("  and starts no second hold beside it", () => holds(f).length <= 3);
    await f.fire("session.end", { reason: "other" });
  }
  {
    const f = await fixture(ORCA);
    await connect(f, CONNECTED);
    const before = holds(f).length;
    // /clear ends the conversation; the server releases its connection.
    await f.fire("session.end", { reason: "clear" });
    await f.advance(3 * 7_200_000);
    await cell("after /clear no further hold is started until the model connects again", () => before === 1 && holds(f).length === before);
  }
  {
    // A reopened chat is a new process: its hooks module starts with nothing held.
    const f = await fixture(ORCA);
    await f.fire("session.start", { source: "resume" });
    f.bind();
    await f.advance(3 * 7_200_000);
    await cell("a resumed session starts no hold before its own cotal_connect", () => holds(f).length === 0);
    await f.fire("tool.call", { tool: CONNECT, tool_use_id: "connect-resumed" }, answer(CONNECTED));
    await cell("  and starts one once that connect connects", () => holds(f).length === 1);
    await f.fire("session.end", { reason: "other" });
  }

  // ---- A: the hold process -----------------------------------------------------------------
  // The server marks a session while it follows its request or holds its connection; the shipped
  // marks are this process's own, as the plugin server's would be.
  const { markNeeded } = await import("../src/sdk-hold.js") as { markNeeded(session: string, why: "request" | "connection", on: boolean): void };
  const hold = (session: string) => {
    const p = spawn(process.execPath, ["--import", "tsx", "src/monitor.ts", "--hold", session], { cwd: ROOT, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout!.on("data", (d: Buffer) => { out += d.toString(); });
    const exited = new Promise<number | null>((resolve) => p.once("exit", resolve));
    return { p, exited, out: () => out };
  };
  const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<"running">((r) => setTimeout(() => r("running"), ms))]);
  {
    // With its shell alive and no marks, a hold runs on: it ends only by the hooks module's TaskStop,
    // which costs no turn, never by itself.
    const h = hold("hold-process-unmarked");
    const early = await within(h.exited, 30_000);
    await cell("a hold whose shell lives keeps running past 30 s with no marks, and prints nothing", () => early === "running" && h.out() === "");
    h.p.kill("SIGKILL");
  }
  {
    // Its shell gone, nobody is left to tell, so it ends.
    const shell = spawn("sh", ["-c", `"${process.execPath}" --import tsx src/monitor.ts --hold hold-process-orphan & echo $!; wait`],
      { cwd: ROOT, env: childEnv, stdio: ["ignore", "pipe", "ignore"] });
    const pid = await new Promise<number>((resolve) => shell.stdout!.once("data", (d: Buffer) => resolve(Number(String(d).trim()))));
    await new Promise((r) => setTimeout(r, 3_000));
    shell.kill("SIGKILL");
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) {
      await new Promise((r) => setTimeout(r, 500));
      try { process.kill(pid, 0); } catch { gone = true; }
    }
    await cell("a hold whose shell is gone exits within 20 s", () => gone);
    if (!gone) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  {
    // The check the hooks module runs: exit 0 while a live server marks the session, 1 otherwise.
    const session = "hold-process-check";
    const check = () => spawnSync(process.execPath, ["--import", "tsx", "src/monitor.ts", "--hold-needed", session],
      { cwd: ROOT, env: childEnv, encoding: "utf8", timeout: 30_000 });
    markNeeded(session, "connection", true);
    const marked = check();
    markNeeded(session, "connection", false);
    const unmarked = check();
    await cell("the hold check answers needed while a live server marks the session, and not-needed after, in words", () =>
      marked.status === 0 && marked.stdout === "needed\n" && unmarked.status === 1 && unmarked.stdout === "not-needed\n");
    // A mark that is not a pid says nothing either way.
    writeFileSync(join(scratch, `cotal-claude-hold-${process.getuid?.() ?? 0}`, `${session}.need`), "not a pid");
    const malformed = check();
    await cell("  and a malformed mark answers neither", () => malformed.status !== 0 && malformed.status !== 1 && !/needed/.test(malformed.stdout));
    rmSync(join(scratch, `cotal-claude-hold-${process.getuid?.() ?? 0}`, `${session}.need`), { force: true });
    const markFile = join(scratch, `cotal-claude-hold-${process.getuid?.() ?? 0}`, `${session}.need`);
    // A process that has exited: only ESRCH proves the mark's server is gone.
    const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    writeFileSync(markFile, gone.stdout);
    const exited = check();
    await cell("  a mark whose process has exited answers not-needed", () => exited.status === 1 && exited.stdout === "not-needed\n");
    // pid 1 exists for every user: alive whether the probe is allowed (root) or refused (EPERM).
    writeFileSync(markFile, "1");
    const permitted = check();
    await cell("  a mark whose process is alive but not this user's answers needed", () => permitted.status === 0 && permitted.stdout === "needed\n");
    // Past any process id the kernel gives out: the probe cannot say, so the check answers neither.
    writeFileSync(markFile, "9999999999");
    const outOfRange = check();
    await cell("  a mark with an out-of-range pid answers neither", () => outOfRange.status !== 0 && outOfRange.status !== 1 && !/needed/.test(outOfRange.stdout));
    rmSync(markFile, { force: true });
    // A mark that is a directory cannot be read. The temporary directory itself stays usable, since
    // the check runs under tsx, which keeps its cache there.
    mkdirSync(markFile);
    const unreadable = check();
    rmSync(markFile, { recursive: true, force: true });
    await cell("  and a check that cannot read the marks exits 2 with no word", () =>
      unreadable.status === 2 && !/needed/.test(unreadable.stdout));
  }

  {
    // The host process as a hooks module's child sees it: its parent, and that parent's start.
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/monitor.ts", "--native", "--hold-host"],
      { cwd: ROOT, env: childEnv, encoding: "utf8", timeout: 10_000 });
    let host: { pid?: unknown; start?: unknown } = {};
    try { host = JSON.parse(r.stdout) as typeof host; } catch { /* not an answer */ }
    await cell("the host identity names the process that ran the check, with its start", () =>
      process.platform !== "linux" && process.platform !== "darwin" ? r.status === 2
        : r.status === 0 && host.pid === process.pid && typeof host.start === "string" && host.start !== "");
  }

  // ---- A: the Stop hook --------------------------------------------------------------------
  {
    const session = "stop-session";
    markNeeded(session, "connection", true);
    const stop = (fields: Record<string, unknown> = {}) => spawnSync(process.execPath, ["--import", "tsx", "src/hook.ts"], {
      cwd: ROOT, env: { ...childEnv, ...ORCA }, encoding: "utf8", timeout: 30_000,
      input: JSON.stringify({ hook_event_name: "Stop", session_id: session, ...fields }),
    }).stdout.trim();
    const answered = stop();
    await cell("a turn of a connected conversation under an app host ends freely, with no hold running", () => answered === "");
    await cell("  and the Stop hook says nothing about holding", () => !KEEP_ALIVE.test(answered));
    markNeeded(session, "connection", false);
  }

  // ---- A: what only Claude Code can show ---------------------------------------------------
  await cell("a hold's end or its replacement shows the model nothing (needs a real Claude Code; see the probe)", () => "unreached");
  await cell("Orca counts a hook-started background command as open work (needs a real Orca)", () => "unreached");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
console.log(`HELD CHAT: ${passed} passed, ${failed} failed, ${unreached} not reached`);
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
