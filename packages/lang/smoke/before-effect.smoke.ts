/**
 * `beforeEffect`: a host policy that sees the kind of the next live effect and can release the run
 * before it. The same table runs on the walker (language version 1) and in the engine's worker
 * thread (version 2), where the question crosses the bridge to the host. It also checks that a branch
 * that was released or held hides no row that could not be recorded in another; the order in which the
 * branches reject is witnessed on the engine in this process. The shipped driver over a broker is
 * covered by implementations/runtime/smoke/before-effect.smoke.ts.
 * Broker-free. Build @cotal-ai/lang first. Run: pnpm smoke:lang-before-effect
 */
import { runInNewContext, runInThisContext } from "node:vm";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { EffectRefused } from "../src/effects.js";
import type { EngineCtx } from "../src/engine/ctx.js";
import { runOnEngine } from "../src/engine/host.js";
import { runInWorker } from "../src/engine/worker.js";
import { run } from "../src/interpret.js";
import type { RunOptions } from "../src/interpret.js";
import { Journal, JournalAppendRejected, type JournalEntry } from "../src/journal.js";
import { resolvePins, type RunPins } from "../src/pins.js";
import type { EffectKind } from "../src/primitives.js";
import { SimHandler } from "../src/sim.js";
import { transform } from "../src/transform/index.js";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}`, detail === undefined ? "" : JSON.stringify(detail)); }
}

type Policy = NonNullable<RunOptions["beforeEffect"]>;
interface Outcome {
  readonly error?: { readonly name: string; readonly message: string };
  /** The last row of each step, which a resume starts from. */
  readonly entries: JournalEntry[];
  /** Every row in the order it was appended. */
  readonly appends: JournalEntry[];
  readonly dispatched: string[];
  /** What the program itself logged, which needs no effect. */
  readonly logged: string[];
  readonly pins: RunPins;
  /** The status of the row the store refused. */
  readonly lost?: string | undefined;
}
interface Drive { readonly source: string; readonly runId: string; readonly policy?: Policy; readonly pins?: RunPins; readonly entries?: readonly JournalEntry[]; readonly effectCeiling?: number;
  /** The store refuses this step's settled row, but only once another branch has reached `ends`. A row
   *  that never gets there is accepted after a while, so the run ends and its cell is red. */
  readonly refuse?: { readonly step: string; readonly ends: "policy" | "held row" } }

const rowOf = (e: JournalEntry) => `${e.scope}/${e.kind}/${e.name}/${e.occurrence}`;

/** Drive one program and answer what the host saw: the outcome, its durable rows and the handler calls. */
async function drive(version: "1" | "2", d: Drive): Promise<Outcome> {
  const dispatched: string[] = [];
  const appends: JournalEntry[] = [];
  const logged: string[] = [];
  let lost: string | undefined, reached = (_at: string): void => {};
  const otherEnded = new Promise<void>((resolve) => { reached = (at) => { if (at === d.refuse?.ends) setImmediate(resolve); }; });
  const onLog = (line: { readonly values: readonly unknown[] }): void => { logged.push(String(line.values[0])); };
  const policy: Policy | undefined = d.policy && ((kind) => { const reason = d.policy!(kind); if (reason !== undefined) reached("policy"); return reason; });
  const durable = new Map((d.entries ?? []).map((e) => [rowOf(e), e]));
  const store = { append: async (e: JournalEntry) => {
    if (e.state === "settled" && e.name === d.refuse?.step) {
      if (await Promise.race([otherEnded.then(() => true), new Promise((r) => setTimeout(r, 5000, false).unref())])) {
        lost = e.status;
        throw new Error("the store refused the row");
      }
    }
    appends.push(e);
    durable.set(rowOf(e), e);
    if (e.status === "refused") reached("held row");
  } };
  const handler = new Proxy(new SimHandler({}), {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (key === "spawn" || key === "sleep") dispatched.push(key);
        if (key === "spawn" && d.refuse?.ends === "held row") return Promise.reject(new EffectRefused("L4006", "this host has no such agent"));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  const pins = d.pins ?? resolvePins({ runId: d.runId, ...(d.effectCeiling !== undefined ? { effectCeiling: d.effectCeiling } : {}) }, 0, version);
  const done = (error?: { name: string; message: string }): Outcome => ({ ...(error !== undefined ? { error } : {}), entries: [...durable.values()], appends, dispatched, logged, pins, lost });
  if (version === "1") {
    try {
      await run(d.source, { runId: d.runId, handler, pins, onLog, journal: new Journal({ run: d.runId, entries: d.entries ?? [], store }), ...(policy !== undefined ? { beforeEffect: policy } : {}) });
      return done();
    } catch (e) { return done(e as Error); }
  }
  const worker = runInWorker(
    { source: d.source, module: transform(d.source).module, runId: d.runId, handler: "bridged", pins, entries: d.entries ?? [] },
    { entry: new URL("../dist/engine/worker-entry.js", import.meta.url), onLog, bridge: { handler, store, ...(policy !== undefined ? { beforeEffect: policy } : {}) } },
  );
  const result = await worker.done;
  return result.ok ? done() : done(result);
}

const GUARDED = `
await sleep("1s", { name: "rest" });
try { await spawn("ops", { name: "worker" }); } catch (e) { log("caught"); await sleep("2s", { name: "caught" }); } finally { log("cleanup"); await sleep("3s", { name: "cleanup" }); }
`;
const names = (o: Outcome) => o.appends.map((e) => `${e.kind}:${e.name}:${e.state}`).join(" ");
const PREFIX = "sleep:rest:pending sleep:rest:settled";

/** One scope named `s` with three branches: `a` spawns after a sleep, `b` sleeps twice and `c` once. */
const A = 'await sleep("1s", { name: "a0" }); await spawn("ops", { name: "a1" });', C = 'await sleep("1s", { name: "c0" });';
const B = 'await sleep("1s", { name: "b0" }); await sleep("1s", { name: "b1" });';
const SCOPES = {
  parallel: `await parallel({ a: async () => { ${A} }, b: async () => { ${B} }, c: async () => { ${C} } }, { name: "s" });`,
  race: `await race({ a: async () => { ${A} }, b: async () => { ${B} }, c: async () => { ${C} } }, { name: "s" });`,
  fanOut: `await fanOut(["a", "b", "c"], async (x) => { if (x === "a") { ${A} } else if (x === "b") { ${B} } else { ${C} } }, { name: "s", key: (x) => x });`,
};
type Closure = (...args: unknown[]) => Promise<unknown>;

/** Runs one of those scopes on the engine in this process and answers how each branch rejected, in
 *  order, and what the run ended with. Once `a` has rejected, the store refuses the last row of `c0`,
 *  which is done, and a row of `b1`: the first, so it never starts, or the last, after its host refused it. */
async function rejections(scope: keyof typeof SCOPES, how: "released" | "held", b1: "pending" | "refused"): Promise<{ order: [string, Error][]; ended: unknown; slept: number }> {
  const order: [string, Error][] = [];
  let release = (): void => {}, slept = 0;
  const aRejected = new Promise<void>((resolve) => { release = () => void setImmediate(resolve); });
  const watch = (branch: string, body: Closure): Closure => async (...args) => {
    try { return await body(...args); }
    catch (e) { order.push([branch, e as Error]); if (branch === "a") release(); throw e; }
  };
  class Handler extends SimHandler {
    override sleep(...args: Parameters<SimHandler["sleep"]>) { slept++; return args[1].key.name === "b1" ? Promise.reject(new EffectRefused("L4006", "this host can't sleep")) : super.sleep(...args); }
    override spawn(...args: Parameters<SimHandler["spawn"]>) { return how === "held" ? Promise.reject(new EffectRefused("L4006", "this host has no such agent")) : super.spawn(...args); }
  }
  const runId = `${scope}-${how}-${b1}-order`;
  // The two rows are on their way when `a` wakes, or the release would keep `b1` from being recorded at all.
  const source = SCOPES[scope].replace('"1s", { name: "a0" }', '"2s", { name: "a0" }');
  const store = { append: async (e: JournalEntry) => {
    if (!(e.name === "b1" && (e.status ?? e.state) === b1) && !(e.name === "c0" && e.state === "settled")) return;
    await aRejected;
    throw new Error(`the store refused the row of ${e.name}`);
  } };
  const evaluate = (module: string) => (ctx: EngineCtx) => (runInThisContext(module) as (ctx: EngineCtx) => () => Promise<unknown>)({ ...ctx,
    effect: (name, args, site) => {
      if (name === "parallel" || name === "race") for (const [k, body] of Object.entries(args[0] as Record<string, Closure>)) (args[0] as Record<string, Closure>)[k] = watch(k, body);
      if (name !== "fanOut") return ctx.effect(name, args, site);
      const body = args[1] as () => Promise<Closure>;
      return ctx.effect(name, [args[0], async () => { const each = await body(); return (x: unknown, i: unknown) => watch(String(x), each)(x, i); }, ...args.slice(2)], site);
    } });
  try {
    await runOnEngine(source, transform(source).module, { runId, handler: new Handler({}), evaluate, journal: new Journal({ run: runId, entries: [], store }), ...(how === "released" ? { beforeEffect: (kind: EffectKind) => kind === "spawn" ? "budget spent" : undefined } : {}) });
    return { order, ended: undefined, slept };
  } catch (e) { return { order, ended: e, slept }; }
}

for (const version of ["1", "2"] as const) {
  const v = `version ${version}`;
  const plain = await drive(version, { source: GUARDED, runId: `plain-${version}` });
  const asked: EffectKind[] = [];
  const allowed = await drive(version, { source: GUARDED, runId: `plain-${version}`, policy: (kind) => { asked.push(kind); return undefined; } });
  check(`${v}: a policy that allows everything changes nothing`, allowed.error === undefined && JSON.stringify(allowed.appends) === JSON.stringify(plain.appends) && allowed.dispatched.join() === plain.dispatched.join() && allowed.logged.join() === "cleanup", names(allowed));
  check(`${v}: it is asked once for each live effect`, asked.join() === "sleep,spawn,sleep", asked);

  const refused = await drive(version, { source: GUARDED, runId: `refuse-${version}`, effectCeiling: 3, policy: (kind) => kind === "spawn" ? "budget spent" : undefined });
  check(`${v}: a refused kind releases the run with the policy's reason`, refused.error?.name === "RunReleased" && refused.error.message.includes("budget spent"), refused.error);
  check(`${v}: the refused effect is neither recorded nor dispatched, and catch and finally do not run`, names(refused) === PREFIX && refused.dispatched.join() === "sleep" && refused.logged.length === 0, [names(refused), refused.dispatched, refused.logged]);

  const later: EffectKind[] = [];
  const resumed = await drive(version, { source: GUARDED, runId: `refuse-${version}`, pins: refused.pins, entries: refused.entries, policy: (kind) => { later.push(kind); return undefined; } });
  check(`${v}: a resume under the same pins finishes, and asks nothing for finished effects`, resumed.error === undefined && later.join() === "spawn,sleep" && resumed.dispatched.join() === "spawn,sleep", [resumed.error, later, resumed.dispatched]);

  const full = await drive(version, { source: GUARDED, runId: `full-${version}`, effectCeiling: 1, policy: (kind) => kind === "spawn" ? "budget spent" : undefined });
  check(`${v}: a refusal is not counted, so a run at its effect ceiling is still released with the reason`, full.error?.name === "RunReleased" && full.error.message.includes("budget spent"), full.error);

  const broken = await drive(version, { source: GUARDED, runId: `broken-${version}`, policy: (kind) => { if (kind === "spawn") throw new Error("ledger offline"); return undefined; } });
  check(`${v}: a policy that throws releases the run and names its fault, and the program cannot catch it`,
    broken.error?.name === "RunReleased" && broken.error.message.includes("ledger offline") && broken.error.message.includes("`spawn`") && names(broken) === PREFIX && broken.dispatched.join() === "sleep" && broken.logged.length === 0, [broken.error, names(broken), broken.logged]);
  for (const [what, answer] of [["null", () => null], ["a function", () => () => "x"], ["a promise that rejects", () => Promise.reject(new Error("ledger offline"))], ["another realm's promise that rejects", () => runInNewContext("Promise.reject(new Error('ledger offline'))")]] as const) {
    const odd = await drive(version, { source: GUARDED, runId: `odd-${what}-${version}`, policy: ((kind: EffectKind) => kind === "spawn" ? answer() : undefined) as unknown as Policy });
    check(`${v}: a policy that answers ${what} releases the run`, odd.error?.name === "RunReleased" && odd.error.message.includes("neither a reason nor undefined before `spawn`") && odd.dispatched.join() === "sleep", [odd.error, odd.dispatched]);
  }

  const RACE = 'await race({ go: async () => await sleep("2s", { name: "go" }), no: async () => { await sleep("1s", { name: "first" }); await spawn("ops", { name: "no" }); } }, { name: "r" }); await sleep("3s", { name: "after" });';
  const raced = await drive(version, { source: RACE, runId: `race-${version}`, policy: (kind) => kind === "spawn" ? "budget spent" : undefined });
  check(`${v}: another branch can still win the race, but no effect starts after the refusal, and the run is released with its reason`,
    raced.error?.name === "RunReleased" && raced.error.message.includes("budget spent") && names(raced) === "race:r:pending sleep:go:pending sleep:first:pending sleep:first:settled sleep:go:settled race:r:settled" && raced.dispatched.join() === "sleep,sleep", [raced.error, names(raced), raced.dispatched]);

  const long = await drive(version, { source: GUARDED, runId: `long-${version}`, policy: () => "é".repeat(200) });
  check(`${v}: a reason of 400 bytes arrives whole`, long.error?.message.endsWith(`: ${"é".repeat(200)}`) === true, long.error);
  const marked = await drive(version, { source: GUARDED, runId: `marked-${version}`, policy: () => "\uFEFFpaused" });
  check(`${v}: a reason keeps a leading byte order mark`, marked.error?.message.endsWith(": \uFEFFpaused") === true, marked.error);
  const both = await drive(version, {
    source: 'await parallel({ a: async () => await sleep("1s", { name: "a" }), b: async () => await spawn("ops", { name: "b" }) }, { name: "p" });',
    runId: `both-${version}`, policy: (kind) => kind === "spawn" ? "budget spent" : undefined,
  });
  check(`${v}: a refusal in one branch leaves an effect another branch was already allowed`,
    both.error?.name === "RunReleased" && names(both) === "parallel:p:pending sleep:a:pending sleep:a:settled" && both.appends.at(-1)?.status === "ok" && both.dispatched.join() === "sleep", [both.error, names(both), both.appends.at(-1)?.status, both.dispatched]);
  for (const [scope, program] of Object.entries(SCOPES)) {
    // The store refuses the row of c's finished sleep, but not before a was released or held.
    for (const [how, ends] of [["released", "policy"], ["held", "held row"]] as const) {
      const d: Drive = { source: `try { ${program} } catch (e) { log("caught " + e.message); }`, runId: `${scope}-${how}-${version}`, ...(how === "released" ? { policy: (kind) => kind === "spawn" ? "budget spent" : undefined } : {}) };
      const refused = await drive(version, { ...d, refuse: { step: "c0", ends } });
      const row = (name: string) => refused.entries.find((x) => x.name === name)?.state;
      check(`${v}: in a ${scope}, a finished step's row that the store refuses ${how === "released" ? "after the policy refused another branch's effect" : "after another branch's refused row was stored"} ends the run, and the scope stays pending`,
        refused.error?.name === "JournalAppendRejected" && refused.dispatched.filter((x) => x === "spawn").length === (how === "held" ? 1 : 0) && refused.lost === "ok" && row("s") === "pending" && row("c0") === "pending" && refused.logged.length === 0, [refused.error, refused.lost, names(refused), refused.logged]);
    }
  }
  const empty = await drive(version, { source: GUARDED, runId: `empty-${version}`, policy: () => "" });
  check(`${v}: an empty reason is a reason too, and stays empty`, empty.error?.name === "RunReleased" && empty.error.message.endsWith("next effect: "), empty.error);
}

for (const scope of ["parallel", "race", "fanOut"] as const) for (const how of ["released", "held"] as const) for (const b1 of ["pending", "refused"] as const) {
  const { order, ended, slept } = await rejections(scope, how, b1);
  const seen = order.map(([branch, e]) => `${branch} ${e.name}${e instanceof JournalAppendRejected ? ` ${e.stepKey.split("/").at(-1)} ${e.state} ${e.status}` : ""}`);
  const rows = ["b JournalAppendRejected sleep:b1#0 pending undefined", "c JournalAppendRejected sleep:c0#0 settled ok"];
  if (b1 === "refused") rows.splice(0, 2, rows[1]!, "b JournalAppendRejected sleep:b1#0 settled refused");
  check(`${scope}: with a branch ${how} first, a second effect ${b1 === "pending" ? "that never started" : "its host refused"} and a finished one, the run ends with the finished one's row`,
    seen.join(", ") === [`a ${how === "held" ? "RunHeld" : "RunReleased"}`, ...rows].join(", ") && slept === (b1 === "pending" ? 3 : 4) && ended === order.find(([branch]) => branch === "c")?.[1], [seen, slept, String(ended)]);
}

/** Runs `source` on the engine in this process with that store, and answers what it ended with and how many sleeps started. */
async function ending(runId: string, source: string, append: (e: JournalEntry) => Promise<void>): Promise<{ ended: unknown; slept: number }> {
  let slept = 0;
  class Handler extends SimHandler { override sleep(...args: Parameters<SimHandler["sleep"]>) { slept++; return super.sleep(...args); } }
  try { await runOnEngine(source, transform(source).module, { runId, handler: new Handler({}), evaluate: (module) => runInThisContext(module) as never, journal: new Journal({ run: runId, entries: [], store: { append } }) }); }
  catch (ended) { return { ended, slept }; }
  return { ended: undefined, slept };
}
const isFinished = (e: unknown) => e instanceof JournalAppendRejected && e.stepKey.endsWith("/sleep:c0#0") && e.status === "ok";

/** `a` wins while the first row of `b1` and the last row of `c0`, which is done, are on their way. So `b1` is cancelled before it
 *  starts, and the store refuses that row and the one of `c0`. */
for (const branches of [["b", "c"], ["c", "b"]]) {
  const body: Record<string, string> = { b: B, c: C }, rows: string[] = [];
  let won = (): void => {};
  const aWon = new Promise<void>((resolve) => { won = () => void setImmediate(resolve); });
  const source = `await race({ ${branches.map((k) => `${k}: async () => { ${body[k]} }`).join(", ")}, a: async () => { await sleep("2s", { name: "a0" }); } }, { name: "s" });`;
  const { ended, slept } = await ending(`race-cancelled-${branches.join("")}`, source, async (e) => {
    if (e.name === "a0" && e.state === "settled") won();
    if (e.name !== "b1" && !(e.name === "c0" && e.state === "settled")) return;
    await aWon;
    if (e.state === "pending") return;
    rows.push(`${e.name} ${e.status}`);
    throw new Error(`the store refused the row of ${e.name}`);
  });
  check(`race: with ${branches.join(" before ")}, a finished step's refused row is named, not the one of a step the winner cancelled before it started`,
    rows.sort().join() === "b1 cancelled,c0 ok" && slept === 3 && isFinished(ended), [rows, slept, String(ended)]);
}

/** The store refuses the first row of `b1`, which never starts, and only then the last row of `c0`, which is done. */
for (const [scope, source] of [
  ["parallel", `await parallel({ b: async () => { ${B} }, c: async () => { ${C} } }, { name: "s" });`],
  ["fanOut", `await fanOut(["b", "c"], async (x) => { if (x === "b") { ${B} } else { ${C} } }, { name: "s", key: (x) => x });`],
] as const) {
  const rows: string[] = [];
  let next = (): void => {};
  const bEnded = new Promise<void>((resolve) => { next = () => void setImmediate(resolve); });
  const { ended, slept } = await ending(`${scope}-row-first`, source, async (e) => {
    if (e.name !== "b1" && !(e.name === "c0" && e.state === "settled")) return;
    if (e.name === "b1") next(); else await bEnded;
    rows.push(`${e.name} ${e.state}`);
    throw new Error(`the store refused the row of ${e.name}`);
  });
  check(`${scope}: a finished step's refused row is named, not the one refused before it of a step that never started`,
    rows.join() === "b1 pending,c0 settled" && slept === 2 && isFinished(ended), [rows, slept, String(ended)]);
}

console.log(`\n${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
