/**
 * `beforeEffect`: a host policy that sees the kind of the next live effect and can release the run
 * before it. The same table runs on the walker (language version 1) and in the engine's worker
 * thread (version 2), where the question crosses the bridge to the host. It also checks that a branch
 * that was released or that failed hides no refused row and no divergence. The shipped driver over a
 * broker is covered by implementations/runtime/smoke/before-effect.smoke.ts.
 * Broker-free. Build @cotal-ai/lang first. Run: pnpm smoke:lang-before-effect
 */
import { runInNewContext } from "node:vm";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { runInWorker } from "../src/engine/worker.js";
import { run } from "../src/interpret.js";
import type { RunOptions } from "../src/interpret.js";
import { Journal, type JournalEntry } from "../src/journal.js";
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
}
interface Drive { readonly source: string; readonly runId: string; readonly policy?: Policy; readonly pins?: RunPins; readonly entries?: readonly JournalEntry[]; readonly effectCeiling?: number;
  /** The step whose settled row the store refuses, late enough for another branch to end first. */
  readonly refuse?: string }

const rowOf = (e: JournalEntry) => `${e.scope}/${e.kind}/${e.name}/${e.occurrence}`;

/** Drive one program and answer what the host saw: the outcome, its durable rows and the handler calls. */
async function drive(version: "1" | "2", d: Drive): Promise<Outcome> {
  const dispatched: string[] = [];
  const appends: JournalEntry[] = [];
  const logged: string[] = [];
  const onLog = (line: { readonly values: readonly unknown[] }): void => { logged.push(String(line.values[0])); };
  const durable = new Map((d.entries ?? []).map((e) => [rowOf(e), e]));
  const store = { append: async (e: JournalEntry) => {
    if (e.state === "settled" && e.name === d.refuse) {
      await new Promise((r) => setTimeout(r, 50));
      throw new Error("the store refused the row");
    }
    appends.push(e);
    durable.set(rowOf(e), e);
  } };
  const handler = new Proxy(new SimHandler({}), {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (key === "spawn" || key === "sleep") dispatched.push(key);
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  const pins = d.pins ?? resolvePins({ runId: d.runId, ...(d.effectCeiling !== undefined ? { effectCeiling: d.effectCeiling } : {}) }, 0, version);
  const done = (error?: { name: string; message: string }): Outcome => ({ ...(error !== undefined ? { error } : {}), entries: [...durable.values()], appends, dispatched, logged, pins });
  if (version === "1") {
    try {
      await run(d.source, { runId: d.runId, handler, pins, onLog, journal: new Journal({ run: d.runId, entries: d.entries ?? [], store }), ...(d.policy !== undefined ? { beforeEffect: d.policy } : {}) });
      return done();
    } catch (e) { return done(e as Error); }
  }
  const worker = runInWorker(
    { source: d.source, module: transform(d.source).module, runId: d.runId, handler: "bridged", pins, entries: d.entries ?? [] },
    { entry: new URL("../dist/engine/worker-entry.js", import.meta.url), onLog, bridge: { handler, store, ...(d.policy !== undefined ? { beforeEffect: d.policy } : {}) } },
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

/** One scope named `s` with the branches `a` and `b`. */
const SCOPES: Record<string, (a: string, b: string) => string> = {
  parallel: (a, b) => `await parallel({ a: async () => { ${a} }, b: async () => { ${b} } }, { name: "s" });`,
  fanOut: (a, b) => `await fanOut(["a", "b"], async (x) => { if (x === "a") { ${a} } else { ${b} } }, { name: "s", key: (x) => x });`,
  race: (a, b) => `await race({ a: async () => { ${a} }, b: async () => { ${b} } }, { name: "s" });`,
};
const nap = (name: string, length = "1s") => `await sleep("${length}", { name: "${name}" });`;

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
  for (const [scope, source] of Object.entries(SCOPES)) {
    const id = `${scope}-${version}`, noSpawn: Policy = (kind) => kind === "spawn" ? "budget spent" : undefined;
    const released = await drive(version, { source: source(nap("a0") + 'await spawn("ops", { name: "a1" });', nap("b0")), runId: `row-${id}`, policy: noSpawn, refuse: "b0" });
    check(`${v}: a row the store refuses in one branch of a ${scope} ends the run although another branch was released`, released.error?.name === "JournalAppendRejected", released.error);
    const failed = await drive(version, { source: `try { ${source(nap("a0") + 'throw { code: "broke", message: "a broke" };', nap("b0"))} } catch (e) { ${nap("after")} }`, runId: `failed-${id}`, refuse: "b0" });
    check(`${v}: a refused row ends the run although another branch of the ${scope} failed, and the scope is not recorded`,
      failed.error?.name === "JournalAppendRejected" && failed.entries.find((e) => e.name === "s")?.state === "pending" && !failed.entries.some((e) => e.name === "after"), [failed.error, names(failed)]);
    // The recorded run stops in b after its second sleep. The edited program changes that sleep, and a ends first.
    const spawnLast = nap("b1") + 'await spawn("ops", { name: "b2" });';
    const recorded = await drive(version, { source: source(nap("a0", "1h"), nap("b0") + spawnLast), runId: `edited-${id}`, policy: noSpawn });
    for (const [how, a] of [["was released", 'await spawn("ops", { name: "a1" });'], ["failed", 'throw { code: "broke", message: "a broke" };']] as const) {
      const edited = await drive(version, {
        source: `try { ${source(a, nap("b0") + spawnLast.replace("1s", "9s"))} } catch (e) { ${nap("after")} }`, runId: `edited-${id}`, pins: recorded.pins, policy: noSpawn,
        entries: recorded.entries.filter((e) => e.name !== "a0"),
      });
      check(`${v}: a branch of a ${scope} that differs from its record ends the run as a divergence although another branch ${how}`,
        edited.error?.name === "RunDivergence" && !edited.entries.some((e) => e.name === "after"), [recorded.error, names(recorded), edited.error, names(edited)]);
    }
  }
  const empty = await drive(version, { source: GUARDED, runId: `empty-${version}`, policy: () => "" });
  check(`${v}: an empty reason is a reason too, and stays empty`, empty.error?.name === "RunReleased" && empty.error.message.endsWith("next effect: "), empty.error);
}

console.log(`\n${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
