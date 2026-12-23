/**
 * `beforeEffect`: a host policy that sees the kind of the next live effect and can release the run
 * before it. The same table runs on the walker (language version 1) and in the engine's worker
 * thread (version 2), where the question crosses the bridge to the host. The shipped driver over a
 * broker is covered by implementations/runtime/smoke/before-effect.smoke.ts.
 * Broker-free. Build @cotal-ai/lang first. Run: pnpm smoke:lang-before-effect
 */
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
interface Outcome { readonly error?: { readonly name: string; readonly message: string }; readonly entries: JournalEntry[]; readonly dispatched: string[]; readonly pins: RunPins }
interface Drive { readonly source: string; readonly runId: string; readonly policy?: Policy; readonly pins?: RunPins; readonly entries?: readonly JournalEntry[]; readonly effectCeiling?: number; readonly realSleepMs?: Readonly<Record<string, number>> }

/** Drive one program and answer what the host saw: the outcome, its durable entries and the handler calls. */
async function drive(version: "1" | "2", d: Drive): Promise<Outcome> {
  const dispatched: string[] = [];
  const durable = new Map((d.entries ?? []).map((e) => [`${e.kind}/${e.name}/${e.occurrence}`, e]));
  const store = { append: async (e: JournalEntry) => { durable.set(`${e.kind}/${e.name}/${e.occurrence}`, e); } };
  const handler = new Proxy(new SimHandler({}), {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (key === "spawn" || key === "sleep") dispatched.push(key);
        // The simulated clock waits while the worker has a question open, so a race against one needs real time.
        const ms = key === "sleep" ? d.realSleepMs?.[(args[0] as { duration: string }).duration] : undefined;
        if (ms !== undefined) return new Promise<null>((resolve) => { setTimeout(() => resolve(null), ms); });
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  const pins = d.pins ?? resolvePins({ runId: d.runId, ...(d.effectCeiling !== undefined ? { effectCeiling: d.effectCeiling } : {}) }, 0, version);
  const done = (error?: { name: string; message: string }): Outcome => ({ ...(error !== undefined ? { error } : {}), entries: [...durable.values()], dispatched, pins });
  if (version === "1") {
    try {
      await run(d.source, { runId: d.runId, handler, pins, journal: new Journal({ run: d.runId, entries: d.entries ?? [], store }), ...(d.policy !== undefined ? { beforeEffect: d.policy } : {}) });
      return done();
    } catch (e) { return done(e as Error); }
  }
  const result = await runInWorker(
    { source: d.source, module: transform(d.source).module, runId: d.runId, handler: "bridged", pins, entries: d.entries ?? [] },
    { entry: new URL("../dist/engine/worker-entry.js", import.meta.url), bridge: { handler, store, ...(d.policy !== undefined ? { beforeEffect: d.policy } : {}) } },
  ).done;
  return result.ok ? done() : done(result);
}

const GUARDED = `
await sleep("1s", { name: "rest" });
try { await spawn("ops", { name: "worker" }); } catch (e) { await sleep("2s", { name: "caught" }); } finally { await sleep("3s", { name: "cleanup" }); }
`;
const names = (o: Outcome) => o.entries.map((e) => `${e.kind}:${e.name}:${e.state}`).join(" ");

for (const version of ["1", "2"] as const) {
  const v = `version ${version}`;
  const plain = await drive(version, { source: GUARDED, runId: `plain-${version}` });
  const asked: EffectKind[] = [];
  const allowed = await drive(version, { source: GUARDED, runId: `plain-${version}`, policy: (kind) => { asked.push(kind); return undefined; } });
  check(`${v}: a policy that allows everything changes nothing`, allowed.error === undefined && JSON.stringify(allowed.entries) === JSON.stringify(plain.entries) && allowed.dispatched.join() === plain.dispatched.join(), names(allowed));
  check(`${v}: it is asked once for each live effect`, asked.join() === "sleep,spawn,sleep", asked);

  const refused = await drive(version, { source: GUARDED, runId: `refuse-${version}`, effectCeiling: 3, policy: (kind) => kind === "spawn" ? "budget spent" : undefined });
  check(`${v}: a refused kind releases the run with the policy's reason`, refused.error?.name === "RunReleased" && refused.error.message.includes("budget spent"), refused.error);
  check(`${v}: the refused effect is neither recorded nor dispatched, and catch and finally do not run`, names(refused) === "sleep:rest:settled" && refused.dispatched.join() === "sleep", [names(refused), refused.dispatched]);

  const later: EffectKind[] = [];
  const resumed = await drive(version, { source: GUARDED, runId: `refuse-${version}`, pins: refused.pins, entries: refused.entries, policy: async (kind) => { later.push(kind); return undefined; } });
  check(`${v}: a resume under the same pins finishes, asks nothing for recorded effects and did not count the refusal`, resumed.error === undefined && later.join() === "spawn,sleep" && resumed.dispatched.join() === "spawn,sleep", [resumed.error, later, resumed.dispatched]);

  for (const [how, policy] of [["throws", () => { throw new Error("ledger offline"); }], ["rejects", () => Promise.reject(new Error("ledger offline"))]] as const) {
    const broken = await drive(version, { source: GUARDED, runId: `broken-${how}-${version}`, policy: (kind) => kind === "spawn" ? policy() : undefined });
    check(`${v}: a policy that ${how} releases the run and names its fault, and the program cannot catch it`,
      broken.error?.name === "RunReleased" && broken.error.message.includes("ledger offline") && broken.error.message.includes("`spawn`") && names(broken) === "sleep:rest:settled" && broken.dispatched.join() === "sleep", [broken.error, names(broken)]);
  }

  const RACE = 'await race({ quick: async () => await sleep("2s", { name: "quick" }), slow: async () => { await sleep("1s", { name: "first" }); return await spawn("ops", { name: "late" }); } }, { name: "r" });';
  let questions = 0;
  const raced = await drive(version, {
    source: RACE, runId: `race-${version}`, realSleepMs: { "1s": 1, "2s": 60 },
    policy: (kind) => kind === "spawn" ? new Promise((resolve) => { questions++; setTimeout(() => resolve(undefined), 250); }) : undefined,
  });
  check(`${v}: a branch that loses its race while the policy answers starts no work`, raced.error === undefined && questions === 1 && !raced.dispatched.includes("spawn") && !names(raced).includes("late"), [raced.error, names(raced), raced.dispatched]);
}

console.log(`\n${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
