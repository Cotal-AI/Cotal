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
interface Drive { readonly source: string; readonly runId: string; readonly policy?: Policy; readonly pins?: RunPins; readonly entries?: readonly JournalEntry[]; readonly effectCeiling?: number }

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
  const worker = runInWorker(
    { source: d.source, module: transform(d.source).module, runId: d.runId, handler: "bridged", pins, entries: d.entries ?? [] },
    { entry: new URL("../dist/engine/worker-entry.js", import.meta.url), bridge: { handler, store, ...(d.policy !== undefined ? { beforeEffect: d.policy } : {}) } },
  );
  const result = await worker.done;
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
  const resumed = await drive(version, { source: GUARDED, runId: `refuse-${version}`, pins: refused.pins, entries: refused.entries, policy: (kind) => { later.push(kind); return undefined; } });
  check(`${v}: a resume under the same pins finishes, and asks nothing for finished effects`, resumed.error === undefined && later.join() === "spawn,sleep" && resumed.dispatched.join() === "spawn,sleep", [resumed.error, later, resumed.dispatched]);

  const full = await drive(version, { source: GUARDED, runId: `full-${version}`, effectCeiling: 1, policy: (kind) => kind === "spawn" ? "budget spent" : undefined });
  check(`${v}: a refusal is not counted, so a run at its effect ceiling is still released with the reason`, full.error?.name === "RunReleased" && full.error.message.includes("budget spent"), full.error);

  const broken = await drive(version, { source: GUARDED, runId: `broken-${version}`, policy: (kind) => { if (kind === "spawn") throw new Error("ledger offline"); return undefined; } });
  check(`${v}: a policy that throws releases the run and names its fault, and the program cannot catch it`,
    broken.error?.name === "RunReleased" && broken.error.message.includes("ledger offline") && broken.error.message.includes("`spawn`") && names(broken) === "sleep:rest:settled" && broken.dispatched.join() === "sleep", [broken.error, names(broken)]);
  for (const [what, answer] of [["null", () => null], ["a function", () => () => "x"], ["a promise that rejects", () => Promise.reject(new Error("ledger offline"))]] as const) {
    const odd = await drive(version, { source: GUARDED, runId: `odd-${what}-${version}`, policy: ((kind: EffectKind) => kind === "spawn" ? answer() : undefined) as unknown as Policy });
    check(`${v}: a policy that answers ${what} releases the run`, odd.error?.name === "RunReleased" && odd.error.message.includes("neither a reason nor undefined before `spawn`") && odd.dispatched.join() === "sleep", [odd.error, odd.dispatched]);
  }

  const RACE = 'await race({ go: async () => await sleep("2s", { name: "go" }), no: async () => { await sleep("1s", { name: "first" }); await spawn("ops", { name: "no" }); } }, { name: "r" }); await sleep("3s", { name: "after" });';
  const raced = await drive(version, { source: RACE, runId: `race-${version}`, policy: (kind) => kind === "spawn" ? "budget spent" : undefined });
  check(`${v}: another branch can still win the race, but no effect starts after the refusal, and the run is released with its reason`,
    raced.error?.name === "RunReleased" && raced.error.message.includes("budget spent") && names(raced) === "race:r:settled sleep:go:settled sleep:first:settled" && raced.dispatched.join() === "sleep,sleep", [raced.error, names(raced), raced.dispatched]);

  const long = await drive(version, { source: GUARDED, runId: `long-${version}`, policy: () => "é".repeat(200) });
  check(`${v}: a reason of 400 bytes arrives whole`, long.error?.message.endsWith(`: ${"é".repeat(200)}`) === true, long.error);
  const empty = await drive(version, { source: GUARDED, runId: `empty-${version}`, policy: () => "" });
  check(`${v}: an empty reason is a reason too, and stays empty`, empty.error?.name === "RunReleased" && empty.error.message.endsWith("next effect: "), empty.error);
}

console.log(`\n${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
