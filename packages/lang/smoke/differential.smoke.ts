/**
 * The primary gate of the compiled engine: the same program, through both engines, one journal.
 *
 * `surface.smoke` holds what the emitted module IS and `engine.smoke` holds what the host's seam
 * DOES. Neither can answer the question this suite exists to answer, which is whether the second
 * engine is the same engine: a transform can emit a closed module that reaches every ruled member
 * and still walk a program in a different order, and order is exactly what a step key records. So
 * each program here runs on the walker and on the engine with nothing between them, and the arms
 * must agree on the value, the log, the refusal, AND the journal entry for entry: the step keys
 * and their sequence, not merely the output.
 *
 * THREE LISTS, AND THE TWO SMALL ONES ARE THE HONEST PART. `CORPUS` must be identical on both
 * arms. `DIVERGENT` is what a decision deliberately made different, each with the answer BOTH arms
 * give, so the day the divergence is retired this suite reds instead of quietly passing. `HELD` is
 * what the engine cannot run yet, each pinned to the way it fails, so landing the missing member
 * reds the hold rather than leaving a program silently outside the gate. A suite that dropped
 * either list would report the same green over a smaller universe.
 *
 * `HELD` IS EMPTY, and this sentence is here because an empty list reads as coverage: nothing is
 * outside the gate for want of a seam member, and the two cells over it therefore assert nothing
 * today. It is kept rather than deleted because the next member to land needs somewhere to be
 * pinned while it is landing, and its count is printed so the emptiness is a number rather than a
 * thing a reader has to notice.
 *
 * AND ITS SUBJECT IS THE IN-PROCESS ENGINE, stated here rather than only beside the evaluator
 * below, because a reader who takes "both engines" from this header will not go looking for the
 * qualification. Every arm here reaches `runOnEngine`/`resumeOnEngine` directly and nothing in this
 * file crosses a worker boundary; the confined evaluator is `engine.smoke`'s worker leg. In-process
 * is the right seam for a journal diff (entries compare entry for entry only when nothing
 * serializes between them) but the two transports are NOT the same function, measured rather than
 * assumed: a structured clone keeps a Date a Date, NaN as NaN, -0 negative and an own `undefined`
 * present, while the durable journal's `JSON.stringify` flattens every one of those to a string,
 * null, 0, and an absent key. So a divergence introduced by the WORKER transport could not red this
 * suite, and each green below is a statement about the two engines rather than about confinement.
 *
 * AND ITS ARMS ARE UNSERIALIZED, which is the second half of the same qualification and the half
 * that is easier to misread, because it limits a number this file PRINTS rather than a path it
 * declines to take. TWO DIFFERENT ZEROS SIT NEAR EACH OTHER HERE AND THEY ARE NOT THE SAME CLAIM.
 *
 * THE FIRST IS THIS SUITE'S OWN VERDICT. `differences` compares the two arms entry by entry
 * through `JSON.stringify` and nothing else, so a value both arms flatten the same way compares
 * EQUAL. A differential is blind to symmetric loss by construction, and the flattener doing it
 * here is the comparator's own stringify. That is not a property this suite can test, because a
 * suite cannot see a difference its own comparison erases.
 *
 * THE SECOND IS THE ENTRY SWEEP'S ZERO, AND IT IS CORPUS-LIMITED RATHER THAN DEFEATED BY ANYTHING.
 * `jsonBlind` runs over `journal.entries()`, which are LIVE in-process values: no encoding happens
 * on that path at all, and it flags a function directly, as its own planted control requires. A
 * corpus program whose entry carried a function would therefore have RED that cell, before any
 * rule refused it. The zero says the corpus holds no such program. It does not say the sweep could
 * not have seen one.
 *
 * KEEPING THEM APART MATTERS BECAUSE THE DURABLE ENCODER IS ON NEITHER PATH. A record is flattened
 * when a store writes it, which this suite never does. So neither zero speaks to whether the
 * durable path is faithful, and neither should be cited as though it did.
 */
import { resumeOnEngine, runOnEngine } from "../src/engine/host.js";
import { Journal, type JournalEntry } from "../src/journal.js";
import { resume as walkResume, run as walk } from "../src/interpret.js";
import { SimHandler } from "../src/sim.js";
import { ENGINE_LANGUAGE_VERSION, WALKER_LANGUAGE_VERSION, resolvePins } from "../src/pins.js";
import { transform } from "../src/transform/index.js";
import { validate } from "../src/grammar.js";
import { BUILTINS, EFFECT_KINDS, EVENT_CONSTRUCTORS, PRIMITIVES, PURE_PRIMITIVES } from "../src/primitives.js";
import { ADMITTED_NODES } from "../src/syntax.js";
import { assertNoCode } from "../src/values.js";
import { parseModule, unbound } from "./_module-shape.js";
import { parse } from "acorn";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { parseSuiteSources } from "../../../scripts/mutation-suite-metadata.mjs";

let pass = 0;
const failures: string[] = [];
/**
 * COUNTING, NOT FAIL-FAST, and that is a property of what this suite is for.
 *
 * A differential run's answer is "which programs disagree", and a suite that exits at the first one
 * reports a single divergence where there may be nine, and the engine host reads this output to know
 * what to fix. It also makes the mutation proof honest: with a fail-fast suite every mutation is
 * graded on whichever cell happens to be earliest, so a mutation aimed at ORDER is judged by a cell
 * about member reads. The summary line at the bottom prints on both outcomes, which is what lets
 * `mutation-proof` tell a real red from a run that died early.
 */
/** Every cell this suite printed, passed or failed, in order. The config audit at the bottom reads it. */
const CELLS: string[] = [];
const ok = (name: string, cond: boolean, extra?: unknown) => {
  CELLS.push(name);
  if (cond) {
    pass++;
    console.log(`  ok ${name}`);
    return;
  }
  failures.push(name);
  console.log(`  FAIL ${name}${extra !== undefined ? ` - ${JSON.stringify(extra)}` : ""}`);
};

const SEED = "differential-seed";
const AT = 1_700_000_000_000;

/**
 * Turning a module string into a function.
 *
 * A plain evaluator, and `host.ts` requires the caller to say so: this suite compares two engines
 * on validator-accepted source inside a test process, where confinement is not what is under test.
 * The worker's evaluator is the confined one.
 */
const evaluate = (module: string) => new Function(`return (${module})`)() as never;

interface Arm {
  readonly value: unknown;
  readonly logs: readonly unknown[][];
  readonly entries: readonly JournalEntry[];
  readonly error: string | null;
}

const arm = async (kind: "walker" | "engine", source: string, script: object): Promise<Arm> => {
  const logs: unknown[][] = [];
  // A HANDLER IS STATEFUL, so each arm gets its own from the same script. Sharing one would let the
  // first arm consume the scripted turns and the second see a different world.
  const handler = new SimHandler(script as never);
  const journal = new Journal({ run: "d" });
  const options = { runId: "d", handler, journal, seed: SEED, startedAt: AT, onLog: (l: { values: readonly unknown[] }) => logs.push([...l.values]) };
  try {
    const r = kind === "walker" ? await walk(source, options) : await runOnEngine(source, transform(source).module, { ...options, evaluate });
    return { value: r.value, logs, entries: r.journal.entries(), error: null };
  } catch (e) {
    return { value: undefined, logs, entries: journal.entries(), error: (e as { code?: string }).code ?? `${(e as Error).name}: ${(e as Error).message.slice(0, 80)}` };
  }
};

// CYCLE-SAFE, because the grader must outlive the graded. No value a CORRECT run produces is
// cyclic once it reaches a log (the corpus never logs one whole), so the plain spelling serves every
// green comparison byte-for-byte — but the one time a cycle DOES arrive is under a mutant that
// broke that refusal, and a comparator that throws right there kills the suite before the cell
// that would have named the defect. The fallback runs only when the plain spelling has already
// thrown, so an acyclic value that merely SHARES a reference is never mislabelled, and two
// distinct cycles rendering alike costs nothing: a run carrying any cycle has already failed its
// declared code.
const j = (v: unknown): string => {
  try {
    return JSON.stringify(v);
  } catch {
    const seen = new WeakSet<object>();
    return JSON.stringify(v, (_k, x: unknown) => {
      if (typeof x === "object" && x !== null) {
        if (seen.has(x)) return "[Circular]";
        seen.add(x);
      }
      return x;
    });
  }
};

/** Which language each engine speaks: the pin every cross-engine refusal below is named for. */
const versionOf = { walker: WALKER_LANGUAGE_VERSION, engine: ENGINE_LANGUAGE_VERSION };

/**
 * What a logged value IS, where JSON cannot say.
 *
 * `JSON.stringify` draws `undefined`, `null`, a FUNCTION, NaN and both infinities all as `null`, so
 * a comparison over the rendering answers "identical" for five different facts, including the one
 * this suite cares about most, a live closure handed to a host where the other arm handed absence.
 * Measured, not reasoned: `log((x) => x)` and `log(o.b)` both render `[[null]]` on the walker.
 *
 * Five decisions here, each on purpose, and the fourth and fifth came from the engine host after it
 * ran the first spelling against the pairs it has to separate. `null` is NAMED rather than left as
 * "object", because undefined-versus-null is the distinction the engine leans on hardest (it is why
 * `get`'s cell test is `hasOwn` and not truthiness). NaN and the infinities are named for the same
 * reason they are the problem: JSON draws them as `null` too. NEGATIVE ZERO is named, because JSON
 * draws it as `0` and `0 / -1` is an ordinary program. A container that CARRIES CODE anywhere
 * inside it is named apart from one that does not: a shallow `typeof` drew `{ g: (x) => x }` and
 * `{}` alike, which is the exact pair these rows exist to separate, and it is the NESTED closure
 * rather than the bare one that killed the worker with a DataCloneError. Everything else is bare
 * `typeof`: this stays a SHAPE, one bit per hazard, with no key names, depth or ordering in it, so
 * it never becomes a second serializer with blind spots of its own to argue about.
 *
 * ONE OF THESE FIVE DECISIONS HAS NO MUTANT BEHIND IT, and the reason is worth more than the note.
 * Naming `null` is descriptive, not discriminating: a control can only grade this signature where
 * the RENDERING already calls both arms identical, so a pair that could grade the `null` clause has
 * to be `null` against a value JSON also draws as `null`, and that set is exactly undefined, a
 * function, NaN, +Infinity and -Infinity, every one of them separately named already. `null`
 * against a record diverges a leg earlier, on the rendering. So an unnamed `null` falling to typeof
 * "object" cannot collide with anything, and no mutant for this clause can exist. That is a
 * stronger statement than a measured survivor: a survivor says the suite did not notice, and
 * invites someone to write the missing cell. This says there is no cell to write. The clause stays
 * because it says what the value IS, and a reader who assumes every decision here is graded should
 * learn from this comment that one is not.
 *
 * `carriesCode` CATCHES `assertNoCode` rather than re-implementing it, which is the load-bearing
 * part: that predicate is what the log rule itself is built on, so the signature and the rule
 * cannot drift apart. A hand-rolled walk here (which is what the first version of this file had)
 * is a second answer to "does this carry code", and the first one to change is the one nobody
 * re-reads. It carries its own `seen` set, so a cyclic value costs nothing extra, and arrays come
 * along for free because `typeof []` is "object": `[fn]` and `[undefined]` both render `[null]`.
 */
const carriesCode = (v: unknown): boolean => {
  try {
    assertNoCode(v, "v");
    return false;
  } catch {
    return true;
  }
};

const shapeOf = (v: unknown): string =>
  v === null
    ? "null"
    : Object.is(v, -0)
      ? "-0"
      : typeof v === "number" && Number.isNaN(v)
        ? "NaN"
        : typeof v === "number" && !Number.isFinite(v)
          ? v > 0
            ? "Infinity"
            : "-Infinity"
          : typeof v === "object"
            ? carriesCode(v)
              ? "object+code"
              : "object"
            : typeof v;

const shapes = (logs: readonly (readonly unknown[])[]): string => j(logs.map((line) => line.map(shapeOf)));

/**
 * Where a value would NOT SURVIVE a round trip through `JSON.stringify`, as paths. Empty means the
 * rendering is faithful and a comparison over it answers about the value.
 *
 * The log leg has a shape signature because its values are program data and a closure handed to a
 * host renders as `null`. The ENTRY leg has none: it compares renderings, entry by entry. That is
 * only sound while no journal entry can carry a value the rendering flattens, and "only sound
 * while" is a premise, so it is measured over the corpus below rather than asserted here.
 *
 * THE LIST IS BY MECHANISM, NOT BY THE FIVE THAT CAME TO MIND. The first spelling named -0, NaN,
 * the infinities, absence and code (the five the log leg's signature names) and would have called
 * an entry faithful while it carried a `Date` (drawn as its own ISO string, so the date and the
 * string compare equal), a `Map` or a `Set` (drawn as `{}`, so a full one and an empty record
 * compare equal), or a HOLE in an array (`Object.entries` skips holes, so the walk never reached
 * it). A journal entry is plain data by contract, so the rule here is that shape: anything that is
 * not a plain record, an array or a primitive JSON draws faithfully is named, whatever it is.
 */
const jsonBlind = (v: unknown, path: string): string[] => {
  if (Object.is(v, -0)) return [`${path} = -0`];
  if (typeof v === "number" && (Number.isNaN(v) || !Number.isFinite(v))) return [`${path} = ${v}`];
  if (v === undefined) return [`${path} = undefined`];
  if (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") return [`${path} = ${typeof v}`];
  if (v === null || typeof v !== "object") return [];
  if (Array.isArray(v)) {
    const out: string[] = [];
    for (let i = 0; i < v.length; i += 1) out.push(...(i in v ? jsonBlind(v[i], `${path}[${i}]`) : [`${path}[${i}] = hole`]));
    return out;
  }
  // A RECORD OR NOTHING. `Object.entries` walks a `Date`, a `Map` and a class instance alike and
  // finds no own enumerable keys on any of them, so recursing past this line would report every one
  // of them faithful. The language's own records are prototype-less, which is why null passes here.
  const proto = Object.getPrototypeOf(v) as object | null;
  if (proto !== Object.prototype && proto !== null) return [`${path} = ${(v as { constructor?: { name?: string } }).constructor?.name ?? "exotic"}`];
  return Object.entries(v as object).flatMap(([k, x]) => jsonBlind(x, `${path}.${k}`));
};

/**
 * What an arm answered, as one string: its refusal if it raised one, AND the lines it logged before
 * it did, with their shapes.
 *
 * THE LOGS ARE HERE FOR REFUSING ARMS TOO, and they were not, which cost a whole leg of every
 * declared divergence that ends in an abort. Collapsed to the bare code, a row pinned to "L4016"
 * says the engine refused and says NOTHING about when, so a sink that hands the line to the host
 * and refuses afterwards satisfies the pin exactly. Measured: with the old spelling, moving
 * `run.onLog?.(line)` above the walk in the engine's log sink left all three L4016 rows BYTE
 * IDENTICAL while the closure the rule promises never to hand over reached the host on every one.
 * The corpus never had this hole (`differences` compares logs whether or not an arm refused) so
 * this was a divergence-only blind spot, which is the half of the file with the fewest readers.
 */
const answer = (a: Arm): string => `${a.error !== null ? `${a.error} ` : ""}logs ${j(a.logs)} shapes ${shapes(a.logs)}`;

/** Where two arms differ, as the field names. Empty means identical. */
const differences = (a: Arm, b: Arm): string[] => {
  const out: string[] = [];
  // NO PROGRAM REACHES THIS LEG TODAY: a top-level `return` is a validation refusal (L1024), so a
  // validated program's run value is always absence. Kept rather than deleted, because the cell
  // below MEASURES that over the whole corpus: the day a program can produce a value, that cell
  // reds and this line is live evidence again instead of a comparison nobody restored.
  if (j(a.value) !== j(b.value)) out.push("value");
  if (j(a.logs) !== j(b.logs)) out.push("logs");
  // AND WHAT THE RENDERING CANNOT SAY, as its OWN label rather than folded into "logs": a shape-only
  // divergence is one where the line above already answered "identical", so hiding it there would
  // report the difference under a name that had just denied it.
  if (shapes(a.logs) !== shapes(b.logs)) out.push("log shapes");
  if (a.error !== b.error) out.push("error");
  // ENTRY FOR ENTRY, in order. A journal that agreed as a set and disagreed on sequence would be a
  // replay that resumes into the wrong step, which is the failure this whole gate exists to catch.
  if (a.entries.length !== b.entries.length) out.push("entry count");
  else for (let i = 0; i < a.entries.length; i += 1) if (j(a.entries[i]) !== j(b.entries[i])) out.push(`entry ${i}`);
  return out;
};

// ---- the corpus ----------------------------------------------------------------------------------

const WORKFLOW_SCRIPT = {
  turns: {
    "draft-plan": { status: "done" },
    build: [
      { status: "blocked" },
      { status: "done" },
    ],
    unblock: { status: "done" },
  },
  checkpoints: { "approve-plan": { status: "resolved", value: true, at: 0 } },
  clock: { start: 1_000_000 },
};

/**
 * A corpus program, its handler script, and WHAT IT MUST DO: the fourth element is the refusal the
 * program is written to produce, and its absence means the program must COMPLETE.
 *
 * Without that split, "identical on both engines" is satisfied by two arms refusing the same thing
 * for a reason nobody wrote the program to test. Measured, and this is why the split exists:
 * `"AB".lower()` and `(2.6).round()` are FREE builtins and not method names, so the curated-methods
 * program errored L4014 on both arms before its first log: a green cell whose subject was never
 * reached, and the only passing cell the string and number tables had.
 */
const CORPUS: readonly (readonly [string, string, object, string?])[] = [
  [
    "a real workflow: spawn, turn, checkpoint, loop",
    `const team = channel("feat-auth");
const planner = await spawn("planner", { worktree: "wt-1", join: [team] });
const builder = await spawn("builder", { worktree: "wt-1", join: [team] });
await turn(planner, { name: "draft-plan" });
const approval = await checkpoint("approve-plan", "Approve the plan?", { timeout: "10m", onExpiry: "proceed" });
if (approval.status === "expired") {
  await notify([planner], { decision: "approve-plan", outcome: "auto-proceeded" });
}
let r = await turn(builder, { name: "build" });
let rounds = 0;
while (r.status === "blocked") {
  rounds = rounds + 1;
  await turn(planner, { name: "unblock" });
  r = await turn(builder, { name: "build" });
}
log("rounds", rounds, r.status);`,
    WORKFLOW_SCRIPT,
  ],
  ["sleep and the run clock", 'await sleep("1m", { name: "s" }); log(now() > 0);', {}],
  ["closures over a for-loop counter", "const fs = []; for (let i = 0; i < 3; i = i + 1) { fs.push(() => i); } let s = 0; for (const f of fs) { s = s + await f(); } log(s);", {}],
  // A per-iteration head can bind a PATTERN. The validator and the walker both accept it; the
  // compiled engine used to throw a raw uncoded Error out of the transform instead of running it.
  ["a per-iteration head binding an array pattern", "const fs = []; for (let [i, j] = [0, 10]; i < 3; i = i + 1) { fs.push(() => i + j); } let s = 0; for (const f of fs) { s = s + await f(); } log(s);", {}],
  ["a per-iteration head binding an object pattern", "let out = []; for (let { a } = { a: 0 }; a < 3; a = a + 1) { out.push(a); } log(out);", {}],
  ["a builtin read as a value", "const f = map; log(f([1, 2], (x) => x), map === map, json === json);", {}],
  ["refusals: a non-function callee", "const f = 1; log(f());", {}, "L4011"],
  // STEP KEYS ARE (scope path, kind, name, occurrence), and the corpus has to reach each component
  // or the comparison is over one shape. These four move the occurrence counter, the name, and the
  // scope path a nested call adds.
  ["the same effect twice, so occurrence counts", 'await sleep("1m", { name: "s" }); await sleep("2m", { name: "s" }); log(now());', {}],
  ["a native participant and its turn", 'const a = await participant({ name: "caller" }); await turn(a, { name: "t" }); log(a.kind, a.agent);', { turns: { t: { status: "done" } } }],
  ["an effect in a loop", 'for (const n of ["a", "b", "c"]) { await sleep("1m", { name: n }); } log(now());', {}],
  ["an effect with no name of its own", 'await sleep("1m"); await sleep("2m"); log(now());', {}],
  ["an effect inside a function, called twice", 'const step = async (n) => { await sleep("1m", { name: n }); return now(); }; log(await step("one"), await step("two"));', {}],
  // EVERY EFFECT KIND THAT JOURNALS, because a step key carries the kind and a corpus of sleeps
  // compares one row of the table. `notify` and `monitor` return nothing and still journal.
  [
    "ask, wait and a timed-out wait",
    'const a = await spawn("one");\nconst answer = await ask(a, { name: "q", schema: { days: "number" } });\nconst got = await wait(replied(a), { name: "w", timeout: "5m" });\nconst missed = await wait(replied(a), { name: "w2", timeout: "5m" });\nlog(answer, got, missed);',
    { asks: { q: { days: 2 } }, events: { w: { value: { ok: true }, at: 0 }, w2: { value: null, at: 0 } } },
  ],
  [
    "notify and monitor, which journal and answer nothing",
    'const a = await spawn("one");\nawait notify([a], { decision: "build", outcome: "blocked" });\nawait monitor(a, { name: "m" });\nlog("done");',
    {},
  ],
  // `waitUntil` ON BOTH ENGINES, and the row is deliberately one that OBSERVES MORE THAN ONCE. A
  // single terminal look would journal one entry and never exercise the property the primitive
  // exists for: the non-terminal observation that leaves the entry pending, the per-observation
  // key namespace its probe's own effects are filed under, and the cadence between them. Two
  // scripted asks make the first look non-terminal and the second terminal, so the recorded
  // journals the two engines are compared byte for byte on carry both shapes.
  [
    "waitUntil: a non-terminal observation, then a terminal one",
    'const a = await spawn("one");\n'
      + 'const seen = await waitUntil(async () => await ask(a, { name: "look", schema: { state: "string" } }),\n'
      + '  { name: "checks", every: "1m", deadline: "10m", terminal: (o) => o.state !== "pending" });\n'
      + 'log(seen.state);',
    { asks: { look: [{ state: "pending" }, { state: "completed" }] } },
  ],
  [
    "once: an ask inside it, its value read out of the scope",
    'const a = await spawn("one");\nconst r = await once(async () => await ask(a, { name: "publish", schema: { commentId: "number" } }), { name: "publish-360" });\nlog(r.commentId);',
    { asks: { publish: { commentId: 7 } } },
  ],
  [
    "a checkpoint that expires",
    'const c = await checkpoint("go", "Go?", { timeout: "1m", onExpiry: "proceed" });\nlog(c.status);',
    { checkpoints: { go: { status: "expired" } } },
  ],
  [
    "an effect the handler faults",
    'try { const a = await spawn("one"); await turn(a, { name: "t" }); } catch (e) { log(e.code, e.kind); }',
    { turns: { t: { status: "done" } }, faults: [{ at: "turn:t#0", kind: "agent", code: "E_AGENT" }] },
  ],
  [
    "effects before a refusal, so the journal is a prefix",
    'const a = await spawn("one");\nawait sleep("1m", { name: "s" });\nconst o = {};\nlog(o + 1);',
    {},
    "L4018",
  ],
  ["literals and names", 'const a = 1; const b = "t"; const c = true; const d = null; log(a, b, c, d);', {}],
  ["template interpolation", "const n = 2; log(`n=${n}!`);", {}],
  ["array and object literals", "const xs = [1, 2]; const o = { a: 1, b: xs }; log(o, xs);", {}],
  ["spread", "const xs = [1, 2]; const ys = [0, ...xs]; const o = { ...{ a: 1 }, b: 2 }; log(ys, o);", {}],
  ["member read and write", "const o = { a: 1 }; o.a = 2; const xs = [1]; xs[0] = 3; log(o.a, xs[0]);", {}],
  ["nested binary operands", "log((5 + 1) + (3 + 4), 2 * 3 - 4 / 2);", {}],
  ["operators", "const a = 1 + 2 * 3; log(a, -a, ~a, !true, a === 7, a % 2, a ** 2, a > 1, a & 1);", {}],
  ["logical and conditional", "const a = 1 || 2; const b = null ?? 3; log(a, b, a ? 1 : 2, a && b);", {}],
  ["update operators on numbers", "let n = 0; n++; ++n; const o = { c: 0 }; o.c++; log(n, o.c);", {}],
  ["assignment operators", "let n = 1; n += 2; n -= 1; n ||= 9; n &&= 4; let m = null; m ??= 5; log(n, m);", {}],
  ["while with break and continue", "let n = 0; while (true) { n = n + 1; if (n === 2) { continue; } if (n > 3) { break; } } log(n);", {}],
  ["for over items", "let s = 0; for (const x of [1, 2, 3]) { s = s + x; } log(s);", {}],
  ["switch", 'const a = 2; switch (a) { case 1: { log("one"); break; } case 2: { log("two"); break; } default: { log("other"); break; } }', {}],
  ["try/catch/finally and completions", 'const f = () => { try { return 1; } finally { return 2; } }; try { throw { code: "x" }; } catch (e) { log(e.code); } finally { log("done"); } log(await f());', {}],
  ["try with no parameter", "try { throw 1; } catch { log(2); }", {}],
  // THE WHOLE CAUGHT VALUE, not one field of it. `e.code` reads the same on a raw record and on the
  // walker's `{code, kind, message}`, so a catch that bound the raw throw would agree on `e.code`
  // and disagree on everything else - which is exactly what a mutation proved this corpus missed.
  ["the value a catch binds", 'try { throw { code: "x" }; } catch (e) { log(e); }', {}],
  ["catching a value that is not a record", "try { throw 1; } catch (e) { log(e); }", {}],
  ["catching what a refusal throws", "try { const o = {}; log(o + 1); } catch (e) { log(e); }", {}],
  ["destructuring and rest", "const { a, b: bb, ...rest } = { a: 1, b: 2, c: 3 }; const [x, , ...ys] = [1, 2, 3, 4]; log(a, bb, rest, x, ys);", {}],
  ["destructuring assignment", "let a = 1; let b = 2; [a, b] = [b, a]; log(a, b);", {}],
  ["default and rest parameters", "function f(a, b = 2, ...rest) { return a + b + len(rest); } log(await f(1), await f(1, 2, 3, 4));", {}],
  ["a captured mutable binding", "let seen = 0; const bump = () => { seen = seen + 1; }; await bump(); log(seen);", {}],
  ["a recursive named function expression", "const fact = function walk(n) { return n === 0 ? 1 : n * walk(n - 1); }; log(await fact(4));", {}],
  // MEASURED, not assumed: `lower` and `round` are free builtins and not method names, so the
  // program this cell used to run refused L4014 at `"AB".lower()` before its first log, and the
  // string and number tables had no passing cell at all. These are their real entries.
  ["curated methods", 'const xs = [3, 1, 2]; log(xs.map((x) => x + 1), sort(xs), "AB".toLowerCase(), "a,b".split(","), (2.6).toFixed(1), json.stringify({ a: 1 }));', {}],
  ["optional chains", "const o = { a: { b: 1 } }; log(o.a?.b, o.z?.b, o.z?.b.c);", {}],
  // ORDER, WHICH IS WHAT A STEP KEY RECORDS. Both of these journal two sleeps, and the only thing
  // that distinguishes a correct engine from one that evaluates the right side first is which entry
  // is which. A value-only comparison would pass either way: 1 + 1 is 2 whichever sleep ran first.
  ["two effects in one binary expression", 'const f = async (n) => { await sleep("1m", { name: n }); return 1; }; log(await f("a") + await f("b"));', {}],
  ["two effects in one argument list", 'const f = async (n) => { await sleep("1m", { name: n }); return n; }; log(await f("a"), await f("b"));', {}],
  ["two effects in one array literal", 'const f = async (n) => { await sleep("1m", { name: n }); return n; }; log([await f("a"), await f("b")]);', {}],
  ["two effects in one object literal", 'const f = async (n) => { await sleep("1m", { name: n }); return n; }; log({ p: await f("a"), q: await f("b") });', {}],
  ["two effects in one template", 'const f = async (n) => { await sleep("1m", { name: n }); return n; }; log(`${await f("a")}-${await f("b")}`);', {}],
  ["a member write whose key and value are both effects", 'const f = async (n) => { await sleep("1m", { name: n }); return n; }; const o = {}; o[await f("a")] = await f("b"); log(o);', {}],
  ["a compound assignment whose right side is an effect", 'const f = async (n) => { await sleep("1m", { name: n }); return 1; }; let t = 0; t += await f("a"); t += await f("b"); log(t);', {}],
  // SHORT CIRCUIT IS AN ORDER FACT TOO: the effect on the skipped side must not be journalled at all.
  ["a logical operator that skips an effect", 'const f = async (n) => { await sleep("1m", { name: n }); return true; }; const a = false && (await f("skipped")); const b = true || (await f("also-skipped")); const c = true && (await f("taken")); log(a, b, c);', {}],
  ["a conditional that skips an effect", 'const f = async (n) => { await sleep("1m", { name: n }); return n; }; log(1 === 1 ? await f("taken") : await f("skipped"));', {}],
  ["an effect in a loop header, once per pass", 'const f = async (n) => { await sleep("1m", { name: n }); return n; }; let n = 0; while (n < 2 && (await f("c")) === "c") { n = n + 1; } log(n);', {}],
  ["a for-of over an array two effects built", 'const f = async (n) => { await sleep("1m", { name: n }); return n; }; let out = ""; for (const x of [await f("a"), await f("b")]) { out = out + x; } log(out);', {}],
  ["nested calls, inner effect first", 'const f = async (n) => { await sleep("1m", { name: n }); return n; }; const g = async (x) => x + "!"; log(await g(await f("inner")));', {}],
  ["the undefined value", "const u = undefined; log(u === undefined);", {}],
  ["deep recursion", "const f = (n) => (n === 0 ? 0 : n + f(n - 1)); log(await f(50));", {}],
  ["a template that must refuse a record", "const o = { a: 1 }; log(`x=${o}`);", {}, "L4018"],
  ["a template over every scalar", "log(`${null} ${undefined} ${true} ${1.5} ${\"s\"}`);", {}],
  ["an index past the end", "const xs = [1]; log(xs[5]);", {}],
  ["a record shared into a function and written there", "const o = { a: 1 }; const f = async (r) => { r.a = 2; }; await f(o); log(o.a);", {}],
  ["string methods", 'log("Ab Cd".trim(), "a,b".split(","), "abc".slice(1), "ab".repeat(2), "abc".includes("b"), "a-b".replace("-", "+"));', {}],
  ["array methods", "const xs = [3, 1, 2]; log(xs.filter((x) => x > 1), xs.join(\"-\"), xs.at(0), [[1], [2]].flat(), await xs.reduce((a, b) => a + b, 0));", {}],
  ["number edge cases", "log(1 / 0, 0 / 0, -0, 2 ** 53 + 1, round(2.5), floor(2.4));", {}],
  ["a json round trip", "log(json.parse(json.stringify({ a: [1, { b: null }] })));", {}],
  // THE FREE SURFACE, so the coverage cell at the bottom has something to be satisfied by. The pure
  // draws are the sharpest of these: `random`, `randomInt` and `pick` derive from the run seed AND
  // the frame's key PATH, so they agree across engines only if the frames agree about where in the
  // program they are.
  ['the record builtins', 'const o = { a: 1, b: 2 }; log(keys(o), values(o), entries(o), has(o, "a"), merge(o, { c: 3 }));', {}],
  [
    "the array builtins",
    "const xs = [3, 1, 2, 1]; log(find(xs, (x) => x > 2), some(xs, (x) => x > 2), every(xs, (x) => x > 0), reverse(xs), unique(xs), range(3), sum(xs), concat(xs, [9]));",
    {},
  ],
  ["the string builtins", 'log(startsWith("abc", "a"), endsWith("abc", "c"), contains("abc", "b"), upper("ab"), lower("AB"));', {}],
  ["the number builtins", 'log(min(1, 2), max(1, 2), abs(-3), ceil(1.2), parseNumber("42"));', {}],
  ["assert, refusing and passing", 'try { assert(false, "nope"); } catch (e) { log(e.code); } assert(true, "fine"); log("past");', {}],
  ["the seeded pure draws", 'log(random(), randomInt(10), pick([1, 2, 3]), duration("1m"));', {}],
  ["a pure draw inside a function, twice", "const d = () => random(); log(await d(), await d());", {}],
  ["this run's own metadata", "const r = run(); log(r.startedAt > 0, len(r.programHash) > 0);", {}],
  // THE OPTIONAL CALL, ALL OF IT, held out of this corpus until the engine host landed (d556c504)
  // and moved up here in the same change: the flag, the chain the host finishes, and the argument
  // that must not run.
  ["an optional call on a member", "const o = { m: () => 1 }; log(await o.m?.(), await o.z?.());", {}],
  [
    "an optional call's chain, finished by the host",
    'const o = { m: () => ({ x: { y: 2 } }) }; const z = {}; log(o.m?.().x.y, z.q?.().x.y, o.m?.()?.x, z.q?.().trim());',
    {},
  ],
  // THE JOURNAL IS THE EVIDENCE HERE, not the log: the short-circuited call's argument never runs,
  // so this program journals ONE sleep and not two. An eager argument list would journal both, and
  // a resume would replay a step the walker's run never wrote.
  [
    "an optional call evaluates no argument when it short-circuits",
    'const o = { m: (v) => v }; const z = {}; log(await o.m?.(await sleep("1s", { name: "s" })), await z.q?.(await sleep("2s", { name: "t" })));',
    {},
  ],
  ["an optional call on a member that returns undefined", "const o = { m: () => undefined }; try { log(o.m?.().x); } catch (e) { log(e.code); }", {}],
  // THE CONCURRENCY SCOPES, held until the engine's scope call path landed (d556c504). The keyed
  // fan-out is the one that fans out: without `key` the walker refuses L3021 before it reaches the
  // scope at all, which is the refusing-fixture class and is carried as its own declared refusal.
  [
    "a fan-out over one agent",
    'const a = await spawn("one");\nconst rs = await fanOut([a], (m) => turn(m, { name: "t" }), { name: "f", key: (m) => m.agent });\nlog(len(rs));',
    { turns: { t: { status: "done" } } },
  ],
  ["a fan-out with no stable key", 'const a = await spawn("one");\nawait fanOut([a], (m) => turn(m, { name: "t" }), { name: "f" });', { turns: { t: { status: "done" } } }, "L3021"],
  // A MEMBER WRITE HAS TO TRAVEL THROUGH `set`, and until these two nothing in the corpus said so: a
  // native `o[k] = v` emission left every corpus program green and showed up only as a declared
  // divergence. Both refusals are the write path's own - the curated table on the key, the receiver
  // law on a non-record - and neither is reachable from a read.
  ["refusals: a curated key on the write path", 'const o = {}; o.__proto__ = { a: 1 }; log("after");', {}, "L4014"],
  ["refusals: a member written onto a non-record", 'const s = "ab"; s.x = 1; log("after");', {}, "L4010"],
  // AND THE SAME RECEIVER WITH THE ONE KEY THAT HAS A RULE OF ITS OWN: measured identical, both
  // arms L4010, so the receiver law is decided before the thenable law and the order is not a
  // divergence here. It is one line above, where the receiver IS a record.
  ["refusals: a callable then written onto a non-record", '"x".then = () => 1; log("after");', {}, "L4010"],
  // A LOG LINE IS DATA ON THE ENGINE, and the three refusing doors are declared divergences below;
  // this is their mirror, so the engine's rule is not read as "log refuses whatever is unusual":
  // absence and NaN are values, not functions, and both arms log them as they are. The trace is
  // not the journal.
  ["absence and NaN are data, and still log", "const o = { a: 1 }; log(o.b, 0 / 0);", {}],
  // AND THE VALUES JSON CANNOT DRAW, as programs rather than as hand-built control pairs. Measured
  // on both arms: `0 / -1`, `-0` and `0 * -1` are all a true negative zero, and dividing into one
  // gives -Infinity, so the shape leg has live evidence in the corpus and not only in its controls.
  // Both render as `0` and `null`; only the shapes say which value crossed.
  ["negative zero, three ways to reach it", "log(0 / -1, -0, 0 * -1);", {}],
  ["and the sign it carries, read back out", "const n = 0 / -1; log(1 / n);", {}],
  // AND THE SAME QUESTION WHERE THE RECEIVER IS AN ARRAY, which was the divergence this row was
  // written as: the walker answered L4014 and the engine L4018, because the engine asked the value's
  // rule before the member rule. Ruled - target-kind, then the freeze, then that kind's member rule,
  // then the value - and reordered on the engine at 2b5ac15f, so both arms now answer L4014 and this
  // is a corpus row rather than a declared divergence. `then` is not a member of an array any more
  // than `foo` is, whatever is being written into it.
  ["refusals: a callable then written onto an array", 'keys({ a: 1 }).then = () => 1; log("after");', {}, "L4014"],
  ["refusals: a non-member written onto an array, the control", 'keys({ a: 1 }).foo = 1; log("after");', {}, "L4014"],
  // AND THE VALUE LAW ON A RECORD, which is what all of the rows above are pointed at and what none
  // of them could reach. These six were NOT COMPARABLE until #657. The walker had no gate on the way
  // in, so writing a callable `then` onto a record completed there while the engine refused - three
  // declared divergences - and the ones that went on to touch the record afterwards took the
  // oracle's own PROCESS down, which is a third thing again and is why they sat in a quarantine
  // instead of a list. #657 gave the walker the rule at its four record-member write sites and the
  // engine adopted the walker's code, so all six now refuse L4021 on both arms. Measured before
  // they were moved, and the part a shared code does not buy on its own: empty log and an EMPTY
  // JOURNAL on both arms, so the prefixes are equal and not only the answers. Both spellings of the
  // key, because it is the one thing a reader expects to change the answer and it does not; and the
  // two branch names, because a branch called `then` makes the scope's own result record awaitable
  // and the refusal has to land on the argument literal, ahead of the scope digest - one entry
  // written there and these two rows would diverge on entry count with the same code on both arms.
  ["refusals: a callable then written onto a record", 'const o = {}; o.then = (r) => { r(1); }; log("after");', {}, "L4021"],
  ["refusals: a callable then written onto a record, computed", 'const o = {}; const k = "then"; o[k] = (r) => { r(1); }; log("after");', {}, "L4021"],
  ["refusals: a callable then and nothing after it", "const o = {}; o.then = (r) => { r(1); };", {}, "L4021"],
  ["refusals: a callable then, then a later reference to the record", 'const o = {}; o.then = (r) => { r(1); }; log("t", typeof o.then);', {}, "L4021"],
  ["refusals: a scope branch named then", 'await parallel({ then: async () => 1 }, { name: "p" });', {}, "L4021"],
  ["refusals: a race branch named then, where one arm is enough", 'await race({ then: async () => 1, b: async () => 2 }, { name: "r" });', {}, "L4021"],
  // AND THE FREEZE, which stands AHEAD of the member rule (the order measured on the walker; this
  // is the shape that shows it as a program). A record handed to a host effect is frozen from then
  // on, and after that BOTH writes are L2031: the member the array does not have, which was L4014
  // one line above, and the member it does have, which completed before it was shared. Without the
  // last two rows "L2031" would just be L4014 wearing another code.
  [
    "refusals: a member written onto a record the host has seen",
    'const sch = { xs: keys({ a: 1 }) };\nawait checkpoint("q", "ok?", { schema: sch });\nsch.xs.foo = 1;',
    { checkpoints: { q: { status: "resolved", by: "sim" } } },
    "L2031",
  ],
  [
    "refusals: even a member it HAS, once the host has seen it",
    'const sch = { xs: keys({ a: 1 }) };\nawait checkpoint("q", "ok?", { schema: sch });\nsch.xs[0] = "z";',
    { checkpoints: { q: { status: "resolved", by: "sim" } } },
    "L2031",
  ],
  ["the same member written before the host saw it, the control", 'const sch = { xs: keys({ a: 1 }) };\nsch.xs[0] = "z";\nlog(sch.xs[0]);', {}],
  // The one admitted node type the gate never spelled, found by the coverage cell below rather than
  // by reading the corpus. An unbraced body is L1009, so a stray `;` between statements is the only
  // spelling the validator admits, and it is what the emitter has to carry through unchanged.
  ["an empty statement", "; let i = 0; while (i < 2) { i = i + 1; }; log(i);", {}],
  // THE DEAD ZONE OVER WRITES, after the read half: the same predicate, the same hoisted record,
  // and `set` carrying the binding name so the early write refuses instead of landing silently.
  // Held until 4f7b994c, and all four shapes the walker distinguishes are compared, not just the
  // loud one.
  // NAMED "plainly" ON PURPOSE: bare, this row's name is a PREFIX of the two below it, and an
  // expectRed is matched as a substring - so a mutant aimed here would report a kill off either of
  // them. A cell name that is a prefix of a sibling is an ambiguous anchor, not just an untidy one.
  ["a dead-zone write, plainly", "const f = () => { n = 1; }; f(); let n = 0; log(n);", {}, "L2004"],
  ["a dead-zone write from a hoisted function", "function f() { n = 2; } f(); let n = 1; log(n);", {}, "L2004"],
  ["a dead-zone write the program catches, after which the declaration still initialises", 'function f() { n = 2; } try { f(); } catch (e) { log(e.code, e.kind); } let n = 1; log(n);', {}],
  ["a compound dead-zone write, refused after its read", 'function f() { n += 2; } try { f(); } catch (e) { log(e.code); } let n = 1; log(n);', {}],
  ["the same write once the declaration has run", "function f() { n = 2; } let n = 1; f(); log(n);", {}],
  // THE DEAD-ZONE HOLD RETIRED, both halves landed: the transform classifies the dead zone as a
  // cell and reads it by name, and the host answers L2004 for an absent own `v`. Held until
  // 93bab769, compared from here on.
  ["a temporal dead zone", "const f = () => x; const r = f(); const x = 1; log(r);", {}, "L2004"],
  ["a temporal dead zone the program catches", 'const f = () => x; try { log(f()); } catch (e) { log(e.code, e.kind); } const x = 1;', {}],
  // AND THE MIRROR: the OPTIONS BAG is evaluated BEFORE the scope. `sleep:warm` lands ahead of
  // `fanOut:f` here, so an emission that deferred everything (rather than the ruled position alone)
  // reds on order in this program while the one below stays green.
  [
    "a fan-out whose key is awaited",
    'const a = await spawn("one");\nconst keyer = async () => { await sleep("1m", { name: "warm" }); return (m) => m.agent; };\nawait fanOut([a], (m) => turn(m, { name: "t" }), { name: "f", key: await keyer() });\nlog("done");',
    { turns: { t: { status: "done" } } },
  ],
  // AND THE BODY IS EVALUATED INSIDE THE SCOPE. Both arms journal `fanOut:f` BEFORE `sleep:warm`,
  // which is what says the body travelled unevaluated: an eager one would have journalled its sleep
  // before the scope entry it belongs inside.
  [
    "a fan-out whose body is awaited",
    'const a = await spawn("one");\nconst choose = async () => { await sleep("1m", { name: "warm" }); return (m) => turn(m, { name: "t" }); };\nawait fanOut([a], await choose(), { name: "f", key: (m) => m.agent });\nlog("done");',
    { turns: { t: { status: "done" } } },
  ],
  [
    "a conclave",
    'const a = await spawn("one");\nawait conclave([a], async (c) => { await notify([a], { decision: "join", outcome: "done" }); return c; }, { name: "k" });\nlog("done");',
    {},
  ],
  [
    "a conclave whose body is awaited",
    'const a = await spawn("one");\nconst body = async (c) => { await notify([a], { decision: "join", outcome: "done" }); return c; };\nawait conclave([a], await (async () => { await sleep("1m", { name: "warm" }); return body; })(), { name: "k" });\nlog("done");',
    {},
  ],
  ["a race, whose losers are digested", 'const r = await race({ a: async () => "a", b: async () => "b" }, { name: "r" });\nlog(r.index);', {}],
  ["a scope combinator", 'await parallel({ one: () => sleep("1m", { name: "one" }), two: () => sleep("2m", { name: "two" }) }, { name: "both" });', {}],
  // ISSUE 647, SETTLED UPSTREAM, AND KEPT HERE RATHER THAN DELETED. `len` used to read the host's
  // `.length` off whatever it was handed, so a function answered the arity of each engine's own
  // closure wrapper (2 on the walker's `(frame, args)` pair, 0 on the engine's rest parameter)
  // and the two arms disagreed on a value no program had written. It now counts an array's
  // elements and a string's units and refuses every other kind with L4016 in the language, before
  // the host is reached. So these three agree and belong in the corpus rather than in DIVERGENT;
  // they stay because a leak that has been closed once is exactly what a later change re-opens
  // without anyone noticing.
  ["len of a free builtin", "log(len(map), len(len));", {}, "L4016"],
  ["len of a program function", "log(len((x) => x));", {}, "L4016"],
  ["len of a hoisted function declaration", "function f(a, b) { return a; } log(len(f));", {}, "L4016"],
  // THE SAME LEAK, IN THE OTHER DIRECTION. The free string spellings cast their arguments where
  // the method table gates them, so `split(s, 5)` coerced the separator to "5" while `s.split(5)`
  // was L4016: one operation, two answers, decided by spelling.
  ["a free string builtin's separator is a string, not a coerced one", 'log(split("a5b", 5));', {}, "L4016"],
  ["a free string builtin's pattern is a string too", 'log(startsWith("abc", 5));', {}, "L4016"],
  ["and its receiver is a string", "log(upper(5));", {}, "L4016"],
  // §5.3: `sort` never answers "equal" for two distinct values. A value with no canonical form
  // used to fall to a stand-in built from `String(v)`, which is "[object Object]" for every
  // record, so two distinct cyclic records compared EQUAL and the order stopped being one.
  // §5.3 gives the order a third rung, ORIGINAL POSITION, which no two distinct entries share; a
  // value with no canonical form ties on the canonical rung and falls through to it, so the sort
  // is still a function of its input and still never answers "equal" for two distinct values.
  ["sort places a value with no canonical form by its original position", 'const a = { n: 1 }; a.self = a;\nconst b = { n: 2 }; b.self = b;\nconst s = sort([b, a]);\nlog(s[0] === b, s[1] === a, len(s));', {}],
  [
    "the event constructors",
    'const a = await spawn("one"); const c = channel("t"); log(message(c), idle(a), down(a), replied(a));',
    {},
  ],
  // Each of them is a function a scope can call, as any other value of the free table is.
  [
    "a pure primitive or an event constructor as the function of a scope",
    `const a = await spawn("one"); const c = channel("t");
log(await fanOut(["x", "y"], channel, { name: "channels", key: (x) => x }));
log(await fanOut([a], replied, { name: "replies", key: (m) => m.agent }), await fanOut([a], down, { name: "downs", key: (m) => m.agent }));
log(await fanOut([c], idle, { name: "idles", key: (x) => x.channel }), await fanOut([c], message, { name: "messages", key: (x) => x.channel }));
const both = await parallel({ here: run, there: run }, { name: "runs" });
const first = await race({ only: run }, { name: "first" });
log(both.here.id === both.there.id, first.index, first.value.id === both.here.id);`,
    {},
  ],
  ["refusals: an event constructor over a value that is no agent", 'await fanOut(["x", 5], replied, { name: "f", key: (x) => `${x}` });', {}, "L3050"],
  // A RECORD HAS NO PROTOTYPE TO REACH, so these three are undefined rather than refused - measured,
  // because the cell that assumed a refusal here was the one a mutation walked straight past.
  ["a record has no prototype to reach", "const o = { a: 1 }; log(o.constructor, o.toString, o.__proto__);", {}],
  // A PROTOTYPE NAME IS NOT IN THE METHOD TABLE. These two read L4020 while the lookup took inherited
  // names, so a call such as `[].constructor()` handed the program the interpreter's frame (#7058).
  // Spec §4.2 makes any member outside the table L4014, read or called.
  ["refusals: a prototype member of a string", 'const s = "a"; log(s.constructor);', {}, "L4014"],
  ["refusals: a prototype member of an array", "const xs = [1]; log(xs.constructor);", {}, "L4014"],
  ["refusals: an inherited constructor called on an array", "const f = [].constructor(); log(keys(f));", {}, "L4014"],
  ["refusals: an inherited constructor called on a string", 'const f = "a".constructor(); log(keys(f));', {}, "L4014"],
  ["refusals: an inherited constructor called on a number", "const f = (5).constructor(); log(keys(f));", {}, "L4014"],
  ["refusals: an inherited method called on an array", 'log([].hasOwnProperty("x"));', {}, "L4014"],
  ["refusals: a member of a function", "const f = () => 1; log(f.call);", {}, "L4014"],
  ["an array's length is a member, not a prototype reach", "const xs = [1, 2]; log(xs.length);", {}],
  ["refusals: a method is not a value", "const xs = [1]; const m = xs.map; log(m);", {}, "L4020"],
  ["refusals: no implicit conversion", "const o = {}; log(o + 1);", {}, "L4018"],
  ["refusals: an update's operand is a record", "const o = { c: {} }; o.c++; log(o.c);", {}, "L4018"],
  ["refusals: an update's operand is a numeric string", 'let n = "5"; n++; log(n);', {}, "L4018"],
  ["refusals: an update's operand is null", "let n = null; n--; log(n);", {}, "L4018"],
  ["refusals: not iterable", "const o = {}; log([...o]);", {}, "L4015"],
];

/** Every journal kind an ENGINE run of a corpus program actually wrote, for the coverage cell. */
const reachedKinds = new Set<string>();

{
  let identical = 0;
  let completes = 0;
  const wrong: string[] = [];
  const valued: string[] = [];
  const scanned: [string, readonly unknown[]][] = [];
  for (const [name, source, script, refuses] of CORPUS) {
    const [w, e] = [await arm("walker", source, script), await arm("engine", source, script)];
    const diff = differences(w, e);
    ok(`identical on both engines: ${name}`, diff.length === 0, {
      differs: diff,
      walker: { value: w.value, logs: w.logs, error: w.error, entries: w.entries.length },
      engine: { value: e.value, logs: e.logs, error: e.error, entries: e.entries.length },
    });
    if (refuses === undefined) {
      if (w.error === null && e.error === null) completes += 1;
      else wrong.push(`${name}: must complete, refused ${w.error ?? "(walker ok)"} / ${e.error ?? "(engine ok)"}`);
    } else if (w.error !== refuses || e.error !== refuses) {
      wrong.push(`${name}: declared ${refuses}, got ${w.error} / ${e.error}`);
    }
    for (const entry of e.entries) reachedKinds.add(entry.kind);
    scanned.push([`${name} / walker`, w.entries], [`${name} / engine`, e.entries]);
    if (w.value !== undefined || e.value !== undefined) valued.push(`${name}: ${j(w.value)} / ${j(e.value)}`);
    identical += 1;
  }
  // AND EACH ONE DID WHAT IT WAS WRITTEN TO DO. A program that refuses before it reaches its subject
  // agrees with itself on both arms and tests nothing; this is the cell that catches that class.
  ok("every corpus program completes, or refuses the code it declares", wrong.length === 0, wrong);
  // AND THE COMPARATOR'S `value` LEG HAS NO PROGRAM BEHIND IT. A top-level `return` is L1024, so a
  // validated program's run value is absence and the leg can only be exercised by hand. Measured
  // here rather than reasoned: when a program can produce a value this reds, and the leg it guards
  // stops being a comparison nobody can reach.
  ok("no validated program produces a run value, so the comparator's value leg is exercised by hand alone", valued.length === 0, valued);
  // AND THE ENTRY LEG'S PREMISE, measured the same way. `differences` walks the journal entry by
  // entry through `JSON.stringify` and nothing else (no shape signature, unlike the log leg) so a
  // journal that differed only by a negative zero, a NaN, an infinity or a hole in an array would
  // compare IDENTICAL, and identical journals is the whole claim of this gate. That is sound today
  // and only today: it holds because no effect records such a value, which is a fact about the
  // effects rather than about the comparison. Measured over every corpus program, both arms.
  // THE ZERO IS PAIRED WITH THE COUNT IT CAME FROM, in one cell and over one array, because those
  // are the two ways it lies: a sweep that looked at nothing reports the same zero as a clean
  // journal, and a count alone says nothing about what was in them. Both read `scanned`, so a sweep
  // that stopped collecting reds here instead of going quiet.
  //
  // EVERY VALUE PATH INTO AN ENTRY NOW HAS A CROSSING RULE IN FRONT OF IT. There are six of them
  // in `perform.ts`: every effect ARGUMENT, every effect RESULT, the EXTERNAL a handler binds from
  // inside an effect's dispatch, the EXTERNAL a handler binds from inside a scope's dispatch, the
  // DETAIL a failure carries, and the scope's own VALUE at the settle. Named by path rather than by
  // line, because a line number in a sentence like this goes stale inside a commit.
  //
  // The rule refuses, measured against this sweep's own list with one probe per row, a non-finite
  // number, absence, a function, a symbol, a bigint, a cycle, a hole in an array, and anything
  // whose prototype is neither `Object.prototype` nor null, which is every `Date`, `Map` and `Set`.
  // So all but one of the kinds swept for below cannot reach an entry at all, and this cell reds
  // the day that boundary moves. (`surface.smoke` holds the boundary itself as L3041 and L3042;
  // this holds the consequence the journal comparison depends on.)
  //
  // THAT COUNT IS A STATEMENT ABOUT `perform.ts` AT THIS SHA, NOT A STANDING FACT, and whoever adds
  // a path into an entry re-derives it from the call sites rather than citing this sentence. That
  // is exactly how the sentence this replaces went wrong: it said three paths with two rules, which
  // was true when it was written and false by the time the guards landed, while reading as durable.
  //
  // WHAT IS LEFT AFTER THEM IS SMALL AND NAMED. Of the kinds this sweep looks for, only negative
  // zero can still reach an entry, and the canonical form equates it anyway. The real residual is
  // records ALREADY WRITTEN, which no door can reach because they were flattened before any rule
  // existed, and which the spec discloses at §10.6.
  //
  // `external` GOT ITS RULE THE WAY THIS FILE PREFERS. It was the third path and the only one with
  // nothing in front of it, and this suite carried a tripwire pinned to a NaN still reaching an
  // entry through it: that cell going red is what retired it. So the sweep below is not the only
  // thing watching that path. It is a second and independent witness, which is what it should have
  // been from the start.
  //
  // AND THIS IS THE ONE CELL HERE THAT IS NOT A COMPARISON, WHICH IS WHY IT IS NEEDED. Both arms
  // reach `Journal.bind` through the same two call sites in `perform.ts` (the engine has no bind
  // wiring of its own) so a handler that binds a `Date` binds it identically on both, and
  // `differences` reports two arms in perfect agreement. A gate built out of two arms cannot see a
  // defect on the path they share, by construction. So this sweep INSPECTS entries rather than
  // comparing them, and that is the reason it belongs in the file whose every other cell compares.
  //
  // AND THERE IT IS NOT A COMPARISON ARTEFACT. The durable record is encoded with
  // `JSON.stringify`, and a started-but-unsettled entry resumes by RE-BINDING to `entry.external`,
  // so a bound `Date` would come back from a restart as a string. The guard, if one is wanted,
  // belongs at the bind seam and not in this file; what belongs here is that the day a bind starts
  // carrying such a value, something says so.
  //
  // THE ONE THAT CROSSES IS NEGATIVE ZERO, because it is finite, and if this ever reds on `-0`
  // alone, a shape signature for the entry leg is the WRONG repair. The canonical form equates -0
  // with 0 (RFC 8785), so the step key's own input hash already does: measured, `digest({ n: -0 })`
  // and `digest({ n: 0 })` are the same sha256, with 1-vs-2 and -1-vs-1 differing as controls. Two
  // journals differing only there are not a divergence the replay contract can see, so the question
  // that red asks is how an uncanonicalized -0 reached an entry, not how to make this comparison
  // sharper than the contract underneath it.
  const entries = scanned.flatMap(([, es]) => es);
  const blind = scanned.flatMap(([where, es]) => es.flatMap((entry, i) => jsonBlind(entry, `${where} entry[${i}]`)));
  ok("no journal entry the corpus produces carries a value JSON cannot draw, and the sweep that says so visited every one", entries.length > 0 && blind.length === 0, {
    entries: entries.length,
    blind,
  });
  // AND THE SWEEP REACHES THE UNGUARDED FIELD, which the paragraph above claims and nothing else
  // asserts. `external` is reached here only because entries are swept WHOLE: strip it on the way
  // in, the way one would to quiet a noisy diff, and the zero above survives while the field that
  // arrives by its own path stops being watched at all.
  const bound = entries.filter((e) => (e as { external?: unknown }).external !== undefined);
  ok("and the corpus binds, so the sweep covers the bound field and not only the effect's own values", bound.length > 0, bound.length);
  console.log(`  (${bound.length} of them carry a bound \`external\`, the field that reaches an entry by its own path)`);
  console.log(`  (${identical} programs identical on both engines: ${completes} complete, ${identical - completes} refuse a declared code)`);
  console.log(`  (${entries.length} journal entries swept across both arms of all ${identical} programs, ${blind.length} carrying a value JSON cannot draw)`);
}

// ---- the comparator's own positive control -------------------------------------------------------

{
  // AN EMPTY DIFFERENCE LIST MEANS "NONE", NEVER "THE COMPARISON DID NOT LOOK". Every cell above is
  // an assertion that a list is empty, so a comparator that returned `[]` for two unrelated runs
  // would report a perfect gate over nothing. These perturb one field at a time and require it to
  // be found, including a journal that agrees as a set and disagrees on ORDER, which is the exact
  // failure the entry-by-entry walk exists for and the one a length check would miss.
  const [source, script] = ['const a = await spawn("one"); const b = await spawn("two"); log(a.agent, b.agent);', {}];
  const base = await arm("walker", source, script);
  ok("the control pair is identical before it is perturbed", differences(base, await arm("engine", source, script)).length === 0);
  ok("the comparator has something to compare", base.entries.length === 2 && base.logs.length === 1, { entries: base.entries.length, logs: base.logs.length });

  const found = (label: string, mutated: Arm, field: string) =>
    ok(`the comparator reports a perturbed ${label}`, differences(base, mutated).includes(field), differences(base, mutated));
  // BUILT BY HAND, and the name says so: no program produces a run value today (the cell above
  // measures that), so this is the only thing that exercises the comparator's `value` leg.
  found("value, built by hand because no program produces one", { ...base, value: "perturbed" }, "value");
  found("log line", { ...base, logs: [["perturbed"]] }, "logs");
  found("refusal", { ...base, error: "L9999" }, "error");
  found("entry count", { ...base, entries: base.entries.slice(1) }, "entry count");
  found("entry order", { ...base, entries: [...base.entries].reverse() }, "entry 0");
  found("step key", { ...base, entries: [{ ...(base.entries[0] as JournalEntry), name: "perturbed" }, base.entries[1] as JournalEntry] }, "entry 0");

  // AND THE LEG THAT ONLY EXISTS BECAUSE THE RENDERING LIES. These four pairs render IDENTICALLY
  // (`JSON.stringify` draws undefined, null, a function, NaN and both infinities all as `null`, and
  // a record carrying a function exactly as an empty one) so the `logs` leg says nothing and the
  // whole difference has to be found by shape. Without this cell the new leg would be a claim about
  // an empty set: every corpus row passes it today, which is precisely when a check cannot show it
  // can fail. The pairs are the five values, and the nesting the shallow version could not see.
  const shapeOnly = (label: string, left: unknown[][], right: unknown[][]) => {
    const a = { ...base, logs: left };
    const b = { ...base, logs: right };
    const d = differences(a, b);
    ok(`the comparator finds a difference the rendering cannot show: ${label}`, !d.includes("logs") && d.includes("log shapes"), {
      rendered: [j(left), j(right)],
      shapes: [shapes(left), shapes(right)],
      differences: d,
    });
  };
  shapeOnly("absence against a literal null", [[undefined]], [[null]]);
  shapeOnly("absence against a live closure, which is the hazard the log rule exists for", [[undefined]], [[(x: number) => x]]);
  shapeOnly("absence against NaN", [[undefined]], [[Number.NaN]]);
  shapeOnly("NaN against Infinity", [[Number.NaN]], [[Number.POSITIVE_INFINITY]]);
  shapeOnly("an empty record against one carrying a function, which is the nesting a shallow signature missed", [[{}]], [[{ g: (x: number) => x }]]);
  shapeOnly("an array of absence against an array carrying code, which renders the same either way", [[[undefined]]], [[[(x: number) => x]]]);
  shapeOnly("zero against negative zero, which `0 / -1` produces in an ordinary program", [[0]], [[-0]]);
  // AND THE NEGATIVE HALF: the shape leg must not report a difference where there is none, or it
  // would red every row in the suite and mean nothing.
  ok("and reports no shape difference between two arms that logged the same values", !differences({ ...base, logs: [[1, "a", null]] }, { ...base, logs: [[1, "a", null]] }).includes("log shapes"));

  // AND THE SCAN BEHIND THE ENTRY LEG'S PREMISE, which is a ZERO and therefore worth nothing on its
  // own: a scan that found nothing anywhere would report the same zero over a journal full of NaN.
  // So it is shown finding one of each kind, nested, in the shape an entry actually has, and the
  // negative arm alongside, because a scan that flagged ordinary data would make the premise
  // unfalsifiable in the other direction.
  const holed = [1, 2];
  delete holed[0];
  const planted = {
    kind: "turn",
    key: "k",
    result: { a: -0, b: [Number.NaN, 1 / 0, -1 / 0], c: [undefined], d: { e: (x: number) => x }, f: holed, g: new Date(0), h: new Map([["k", 1]]), i: new Set([1]), j: Symbol("s"), k: 1n },
  };
  const flattened = jsonBlind(planted, "entry");
  ok("the sweep behind that premise finds everything a rendering flattens, nested where an entry would carry it", flattened.length === 12, flattened);
  ok("and finds nothing in an entry JSON draws faithfully", jsonBlind({ kind: "turn", key: "k", result: { a: 0, b: [1, "s", null], c: { d: true }, e: Object.create(null) as object } }, "entry").length === 0);
}

// ---- what a ruling made different, on purpose ----------------------------------------------------

/**
 * A divergence a ruling DECLARED, with the answer both arms give.
 *
 * Pinned to both answers rather than to "these differ": a divergence retired upstream must red this
 * suite the day it lands, so it is removed in the same change instead of being remembered.
 */
const DIVERGENT: readonly (readonly [string, string, object, string, string])[] = [
  // A LOG LINE IS DATA ON THE ENGINE: its log sink refuses a function anywhere inside a logged value,
  // L4016 naming the value and the path, before the line reaches any transport (the worker cannot
  // even clone one - measured, it died on a host DataCloneError with the emitted module body in the
  // message). The WALKER hands its log values to the host as they are and is left that way on
  // purpose: it replays every run recorded under language version 1, and a v1 record that logs a
  // builtin must replay as recorded (journal.smoke replays a checked-in one). So this is a rule of
  // the engine, declared here with both answers - the walker's is what the comparator's JSON view
  // makes of a live closure. Three doors: the value itself, a function nested in a record, and a
  // namespace, which is a record of them.
  ["a log line is data on the engine: a function value", "log((x) => x);", {}, 'logs [[null]] shapes [["function"]]', "L4016 logs [] shapes []"],
  ["a log line is data on the engine: a record carrying a function", 'log("v", { g: (x) => x });', {}, 'logs [["v",{}]] shapes [["string","object+code"]]', "L4016 logs [] shapes []"],
  ["a log line is data on the engine: a namespace", "log(json);", {}, 'logs [[{}]] shapes [["object+code"]]', "L4016 logs [] shapes []"],
  // AND THE SAME RULE SEEN FROM INSIDE THE PROGRAM, which is not the fact the three above hold.
  // `answer` collapses a refusing arm to its code and throws its log lines away, so on those three
  // rows the engine's log leg was never compared at all until `answer` above started carrying a
  // refusing arm's lines, which it does BECAUSE of this row: the mutant written for it (the
  // handover moved above the sink's walk) left all three byte identical, and rather than leave
  // this row as the list's only witness to that, the collapse was removed and all four now see it.
  // The engine suite holds the position in two cells of its own, so it was never unguarded; what
  // this suite had was a divergence whose engine half only ever appeared as an abort.
  // Caught, it appears as behaviour: the refusal is the program's to catch, it carries the code
  // every other refusal carries, the line that raised it was never emitted, and the run continues
  // past it, so both arms COMPLETE and disagree, and the disagreement is in the log rather than
  // in the outcome.
  [
    "a log line is data on the engine: caught by the program, which then continues",
    'try { log((x) => x); } catch (e) { log("caught", e.code); } log("after");',
    {},
    'logs [[null],["after"]] shapes [["function"],["string"]]',
    'logs [["caught","L4016"],["after"]] shapes [["string","string"],["string"]]',
  ],
];

{
  for (const [name, source, script, walkerAnswer, engineAnswer] of DIVERGENT) {
    const [w, e] = [await arm("walker", source, script), await arm("engine", source, script)];
    ok(`declared divergence, and both answers are what the ruling says: ${name}`, answer(w) === walkerAnswer && answer(e) === engineAnswer, {
      walker: answer(w),
      engine: answer(e),
      expected: { walker: walkerAnswer, engine: engineAnswer },
    });
  }
  console.log(`  (${DIVERGENT.length} declared divergence(s))`);

  // AND EVERY ROW HERE ACTUALLY DIVERGES. A row pinned to the same answer on both arms is a corpus
  // program wearing this list's label: it passes forever, it inflates the count printed above, and
  // it defeats the one promise the list makes, that a divergence retired upstream REDS here the day
  // it lands. The way that promise gets broken is not a typo, it is a repair: the row reds, and the
  // next reader re-pins BOTH sides to the new common answer instead of deleting the row, and the
  // retired divergence is then remembered exactly as the header above says it must not be. Nothing
  // else here can see that, because a re-pinned row satisfies its own cell by construction.
  const agreeing = DIVERGENT.filter(([, , , walkerAnswer, engineAnswer]) => walkerAnswer === engineAnswer).map(([name]) => name);
  ok("every declared divergence names two different answers, so a retired one cannot be re-pinned into a permanent row", agreeing.length === 0, agreeing);

  // WHY 647 WAS A LEAK AND NOT A DISAGREEMENT ABOUT ARITY, kept now that it is settled because the
  // fix is only worth what still watches it. Measured on the oracle before it landed: the walker
  // answered 2 for a function of zero, one and three parameters alike, so it was reading its own
  // wrapper rather than the program's function, and the engine's rest-parameter wrapper read 0 the
  // same way. The three sources below still differ only in arity, and the cell now requires the
  // same REFUSAL from each: an answer that varied with arity would mean a host property is being
  // read again, whichever number came back. This is the cell that says so; the rows above say the
  // two arms agree, which is a different claim.
  const arities: string[] = [];
  for (const source of ["log(len(() => 1));", "log(len((x) => x));", "log(len((a, b, c) => 1));"]) {
    const a = await arm("walker", source, {});
    arities.push(a.error !== null ? a.error : j(a.logs));
  }
  ok("issue 647: neither arm's answer depends on the function's own arity", j(arities) === j(["L4016", "L4016", "L4016"]), arities);
}

// ---- the step budget counts a different thing on each engine ------------------------------------

{
  // languageVersion 2's pin-unit change, held by measurement rather than by a sentence. `stepBudget`
  // bounds ONE WALK and is not journalled, so the walker counts its own dispatches while the engine
  // counts transformed-site hits: the same program, two numbers, neither wrong. What must be true
  // is that the difference NEVER REACHES THE JOURNAL, and that a budget between the two numbers is a
  // divergence that is declared rather than discovered.
  const source = "let n = 0; while (n < 20) { n = n + 1; } log(n);";
  const both = async (stepBudget?: number) => {
    const out: { steps: number; error: string | null; entries: number; logs: unknown[][] }[] = [];
    for (const kind of ["walker", "engine"] as const) {
      const logs: unknown[][] = [];
      const options = {
        runId: "b",
        handler: new SimHandler({}),
        journal: new Journal({ run: "b" }),
        seed: SEED,
        startedAt: AT,
        onLog: (l: { values: readonly unknown[] }) => logs.push([...l.values]),
        ...(stepBudget !== undefined ? { stepBudget } : {}),
      };
      try {
        const r = kind === "walker" ? await walk(source, options) : await runOnEngine(source, transform(source).module, { ...options, evaluate });
        out.push({ steps: r.steps, error: null, entries: r.journal.entries().length, logs });
      } catch (e) {
        out.push({ steps: -1, error: (e as { code?: string }).code ?? "?", entries: 0, logs });
      }
    }
    return out as [(typeof out)[0], (typeof out)[0]];
  };

  const [w, e] = await both();
  ok("both engines finish the program at the default budget", w.error === null && e.error === null, { walker: w.error, engine: e.error });
  ok("and the unit difference does not reach the journal or the log", j(w.logs) === j(e.logs) && w.entries === e.entries, {
    logs: [w.logs, e.logs],
    entries: [w.entries, e.entries],
  });
  ok("the two engines charge the same program different numbers of steps", w.steps !== e.steps, { walker: w.steps, engine: e.steps });
  console.log(`  (the same program: ${w.steps} walker dispatches, ${e.steps} transformed-site hits)`);

  // A budget strictly between the two counts. Declared, and pinned to BOTH answers: if the units
  // ever converge this cell reds and the divergence is retired rather than remembered.
  const between = Math.floor((Math.min(w.steps, e.steps) + Math.max(w.steps, e.steps)) / 2);
  const [wb, eb] = await both(between);
  ok("declared divergence: a budget between the two counts refuses on one engine and not the other", wb.error === "L4013" && eb.error === null, {
    budget: between,
    walker: wb.error,
    engine: eb.error ?? `finished in ${eb.steps}`,
  });
}

// ---- what the engine cannot run yet --------------------------------------------------------------

/** What each arm answers today, pinned so a DIFFERENT wrong answer reds the hold instead of keeping it. */
interface HeldAnswers {
  readonly walker: string;
  readonly engine: string;
}

/**
 * A program held OUT of the corpus, and the refusal that holds it there.
 *
 * Not a comment and not a silent omission: each entry names the substring the engine fails with
 * today, so landing the missing piece turns this cell red and the program moves up into the corpus
 * in the same change. A held list with no assertion is a coverage cap nobody can see.
 */
const HELD: readonly (readonly [string, string, object, readonly string[], HeldAnswers, string])[] = [
];
{
  for (const [name, source, script, expected, pinned, why] of HELD) {
    const [w, e] = [await arm("walker", source, script), await arm("engine", source, script)];
    const diff = differences(w, e);
    // BOTH ARMS' ANSWERS, not only the field names that differ. Pinned to the fields alone, a hold
    // stays green when the engine starts refusing something ELSE and still differs, and the hold would
    // then be recording a fact about the wrong defect. This is the same rule DIVERGENT carries.
    ok(`held out of the corpus, and still differing exactly as it is held: ${name}`, j(diff) === j(expected) && answer(w) === pinned.walker && answer(e) === pinned.engine, {
      differs: diff,
      expected,
      answers: { walker: answer(w), engine: answer(e) },
      pinned,
      why,
    });
  }
  console.log(`  (${HELD.length} program(s) held out of the corpus, each pinned to both arms' answers)`);
}

// ---- what the ORACLE's own process used to not survive -------------------------------------------

/**
 * The three programs the quarantine held, checked from OUTSIDE the suite for the opposite fact.
 *
 * The quarantine is empty: #657 gave the walker its record-member rule, and all three now refuse
 * L4021 to their caller instead of taking the interpreter's own process down - so they are corpus
 * rows above, compared arm against arm like anything else. This section is what replaces the
 * quarantine rather than what is left of it, and it is NOT symmetry: a corpus row runs its program
 * IN THIS PROCESS, and the three ways these used to fail are all ways that a corpus row cannot
 * report. Measured, at the sha before the walker's rule landed: the set door died on an uncaught
 * RuntimeFault that escaped the caller's `try` and killed the process, and BOTH branch-name doors
 * never settled at all - a branch called `then` makes the scope's result record awaitable, so the
 * interpreter's await waits on a promise nothing resolves. Two of those hang this suite forever
 * and the third takes it down mid-run; none of them reds a cell. A child process's exit code is
 * still the only place the fact is observable, so the mechanism stays and the assertion inverts.
 *
 * Two clauses, both load-bearing. The exit code says the process SURVIVED. The printed refusal says
 * the failure reached the caller as a catchable throw carrying the ruled code - which is the part a
 * surviving process does not prove on its own, and the part the corpus rows depend on.
 */
const SURVIVED: readonly (readonly [string, string])[] = [
  ["issue 642 through the set door: a callable then, then any later reference to the record", "refusals: a callable then, then a later reference to the record"],
  ["issue 642 through the branch-name door: a scope branch named then", "refusals: a scope branch named then"],
  ["the same door on a race, where one arm is enough", "refusals: a race branch named then, where one arm is enough"],
];
{
  const child = fileURLToPath(new URL("./walker-child.ts", import.meta.url));
  for (const [name, row] of SURVIVED) {
    // THE SECOND ELEMENT IS A CORPUS ROW'S NAME, NOT A PROGRAM. Written out as a literal it was a
    // second copy of the same source, and nothing made the copies stay equal, so an edit to the
    // corpus row would leave this checking a program the gate no longer runs, and PASSING while it
    // did. That is the worst shape available here: what this section guards is the corpus row
    // hanging the suite, so a silent drift turns the guard into a green cell above a hang. One copy
    // of each program, looked up by name, and a cell of its own for the lookup.
    const entry = CORPUS.find(([n]) => n === row);
    ok(`the survival check names a corpus row that still exists, so the two cannot drift apart: ${name}`, entry !== undefined, { names: row });
    const source = entry === undefined ? "" : entry[1];
    // BOUNDED, because the failure this section guards is a program that NEVER SETTLES. The child
    // is what keeps such a program from hanging the suite, and a child awaited without a deadline
    // moves the hang one process out rather than removing it: the parent blocks in spawnSync and
    // the gate reads as running forever instead of red.
    const run = spawnSync(process.execPath, ["--import", "tsx", child, source],
      { encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
    const out = `${run.stdout}${run.stderr}`;
    ok(`the oracle's own process survives it, and hands the refusal back to its caller: ${name}`,
      run.status === 0 && run.signal === null && out.includes("REFUSED L4021"),
      { status: run.status, signal: run.signal, out: out.slice(0, 160) });
  }
  console.log(`  (${SURVIVED.length} program(s) the oracle used to die on, checked in a child because a regression HANGS this suite rather than reding it)`);
}

// ---- one journal, one engine: each arm resumes its own and refuses the other's -----------------

/**
 * The strongest form of "the same journal", and the one equality alone cannot reach.
 *
 * Two journals can compare equal and still not be interchangeable, because a journal is not a
 * transcript: it is what a RESUMED run reads instead of dispatching. So each program runs on one
 * engine and is then resumed on the OTHER from the journal it wrote, against a handler that
 * REFUSES EVERY EFFECT. A resume that reached the handler at all therefore fails loudly rather
 * than quietly re-dispatching and agreeing by luck.
 *
 * The refusing handler is written here rather than reached for: an empty `SimHandler` looks like
 * one and is not: measured, four of the five programs below RUN TO COMPLETION against it (only the
 * unscripted turn refuses, L6001), so eight of the ten crossings would have proved nothing while
 * reading as though they proved everything.
 */
class RefusesEverything {
  static readonly REACHED = "the resume dispatched an effect instead of reading the journal";
  now(): number {
    return AT;
  }
}
for (const m of ["spawn", "turn", "ask", "checkpoint", "sleep", "wait", "notify", "monitor", "openConclave", "closeConclave"]) {
  (RefusesEverything.prototype as unknown as Record<string, unknown>)[m] = () => {
    throw new Error(`${RefusesEverything.REACHED} (${m})`);
  };
}

const RESUMABLE: readonly (readonly [string, string, object])[] = [
  ["sleep and the run clock", 'await sleep("1m", { name: "s" }); log(now() > 0);', {}],
  ["the same effect twice", 'await sleep("1m", { name: "s" }); await sleep("2m", { name: "s" }); log(now());', {}],
  ["an effect in a loop", 'for (const n of ["a", "b", "c"]) { await sleep("1m", { name: n }); } log(now());', {}],
  ["an effect inside a function, called twice", 'const step = async (n) => { await sleep("1m", { name: n }); return now(); }; log(await step("one"), await step("two"));', {}],
  ["two agents and a turn", 'const a = await spawn("one"); await turn(a, { name: "t" }); log(a.agent);', { turns: { t: { status: "done" } } }],
];

{
  // THE CONTROL FOR THE CONTROL. Every crossing below is silent about the handler, and silence is
  // only evidence if the handler would have spoken. So each resumable program is first run FRESH
  // against the same refusing handler, and every one of them has to fail: that is what makes "the
  // resume said nothing" mean "the resume dispatched nothing".
  let spoke = 0;
  for (const [name, source] of RESUMABLE) {
    let reached = false;
    try {
      await walk(source, { runId: "c", handler: new RefusesEverything() as never, journal: new Journal({ run: "c" }), seed: SEED, startedAt: AT });
    } catch (e) {
      reached = String((e as Error).message).includes(RefusesEverything.REACHED);
    }
    if (reached) spoke += 1;
    else ok(`the refusing handler is reached by a fresh run of: ${name}`, false);
  }
  ok("every resumable program dispatches an effect the refusing handler answers loudly", spoke === RESUMABLE.length, { spoke, of: RESUMABLE.length });

  // A JOURNAL IS REPLAYABLE BY THE ENGINE THAT WROTE IT, AND BY NO OTHER ONE.
  //
  // Both halves are asserted here for every resumable program, because the version split made them
  // opposite answers to the same question and each is worthless alone. Within an engine the journal
  // is still a journal: the resume reads it, dispatches nothing, and lands on the same logs and the
  // same value. Across engines it is refused BY NAME - v1 and v2 are different languages (log is
  // data in one and not the other, and a step is a different unit), so a record replayed by an
  // engine that does not speak its language is exactly what the pin exists to stop. Asserting only
  // the refusal would leave this gate with no proof that a journal can be resumed at all; asserting
  // only the replay would let the split pass unnoticed.
  const resumeOn = async (
    on: "walker" | "engine",
    source: string,
    journal: Journal,
    pins: Awaited<ReturnType<typeof walk>>["pins"],
    sink: unknown[][],
  ) => {
    const back = { runId: "d", handler: new RefusesEverything() as never, pins, seed: SEED, startedAt: AT, onLog: (l: { values: readonly unknown[] }) => sink.push([...l.values]) };
    try {
      const r =
        on === "walker"
          ? await walkResume(source, journal, back as never)
          : await resumeOnEngine(source, transform(source).module, journal, { ...(back as Record<string, unknown>), evaluate } as never);
      return { value: r.value as unknown, fault: null as null | { code?: string; recorded?: unknown; supplied?: unknown } };
    } catch (e) {
      return { value: undefined as unknown, fault: e as { code?: string; recorded?: unknown; supplied?: unknown } };
    }
  };

  let replays = 0;
  let refusals = 0;
  for (const [name, source, script] of RESUMABLE) {
    for (const [wrote, other] of [
      ["walker", "engine"],
      ["engine", "walker"],
    ] as const) {
      const logs: unknown[][] = [];
      const journal = new Journal({ run: "d" });
      const first = { runId: "d", handler: new SimHandler(script as never), journal, seed: SEED, startedAt: AT, onLog: (l: { values: readonly unknown[] }) => logs.push([...l.values]) };
      // THE FIRST RUN IS GUARDED TOO. Unguarded, an engine that cannot finish the program takes the
      // whole suite down before it prints its summary, which reads to `mutation-proof` as a run
      // that died rather than a cell that went red, and discards the evidence it was there to
      // collect. Measured: the argument-order mutant graded INCONCLUSIVE for exactly this.
      let original: Awaited<ReturnType<typeof walk>>;
      try {
        original = wrote === "walker" ? await walk(source, first) : await runOnEngine(source, transform(source).module, { ...first, evaluate });
      } catch (e) {
        ok(`the ${wrote} completes the program it is to be resumed from: ${name}`, false, {
          error: (e as { code?: string }).code ?? `${(e as Error).name}: ${(e as Error).message.slice(0, 80)}`,
        });
        continue;
      }

      // The pins travel with the journal. Re-resolving them would be a different run wearing this
      // one's history: the epoch moves to the resuming host and every pure draw changes.
      const again: unknown[][] = [];
      const own = await resumeOn(wrote, source, original.journal, original.pins, again);
      ok(`the ${wrote} resumes the journal it wrote itself, reading it rather than dispatching: ${name}`, own.fault === null && j(again) === j(logs) && j(own.value) === j(original.value), {
        fault: own.fault === null ? null : (own.fault.code ?? `${(own.fault as Error).name}: ${(own.fault as Error).message.slice(0, 80)}`),
        logs: { first: logs, resumed: again },
        value: { first: original.value, resumed: own.value },
      });
      replays += 1;

      // AND THE OTHER ENGINE REFUSES IT, saying which version wrote the record and which one is
      // reading, where a bare code would be satisfied by any refusal on the path, including one that
      // never looked at the version.
      const across: unknown[][] = [];
      const crossed = await resumeOn(other, source, original.journal, original.pins, across);
      ok(`and the ${other} refuses that journal by name, naming the version that wrote it and its own: ${name}`, crossed.fault !== null && crossed.fault.code === "L5008" && crossed.fault.recorded === versionOf[wrote] && crossed.fault.supplied === versionOf[other] && across.length === 0, {
        code: crossed.fault === null ? null : crossed.fault.code,
        recorded: crossed.fault === null ? null : crossed.fault.recorded,
        supplied: crossed.fault === null ? null : crossed.fault.supplied,
        dispatched: across.length,
      });
      refusals += 1;
    }
  }
  console.log(`  (${replays} journals resumed by the engine that wrote them and ${refusals} refused by the other, every one against a handler that refuses every dispatch)`);
}

// ---- a run its host stopped, finished by the engine that paused it ------------------------------

{
  // THE OPERATIONAL STORY, not a synthetic one. A driver pauses a run - an operator asked, a work
  // horizon was reached - and something else picks it up later. `shouldStop` is asked before every
  // effect that is not already recorded, so the run stops exactly where its journal says it is, and
  // the engine that finishes it need not be the engine that started it. That is the whole promise of
  // the contract stated as one program, and it is checked in BOTH directions.
  const source = 'const a = await spawn("one");\nawait sleep("1m", { name: "s1" });\nawait sleep("2m", { name: "s2" });\nlog("done", a.agent);';
  const finished: { logs: unknown[][]; entries: JournalEntry[]; value: unknown }[] = [];
  for (const [wrote, other] of [
    ["walker", "engine"],
    ["engine", "walker"],
  ] as const) {
    // The pins are resolved ONCE and travel with the journal, the way a run record carries them.
    const pins = resolvePins({ runId: "d", seed: SEED, startedAt: AT }, AT, wrote === "walker" ? WALKER_LANGUAGE_VERSION : ENGINE_LANGUAGE_VERSION);
    const journal = new Journal({ run: "d" });
    // RELEASE ON EFFECTS RECORDED, never on calls to this function. An earlier version counted its
    // own invocations and released on the third, which held only while the interpreter asked once
    // per effect. It asks twice: `perform.ts` reads `shouldStop` before anything is begun, and again
    // after the entry is begun and before the handler is dispatched. So the third call arrived inside
    // the SECOND effect and released with one entry written, failing a cell that names two. Settled
    // entries are the unit the cell is about, and a pending entry is not one: counting every entry
    // would release at the second effect's post-begin read and settle a refusal for a sleep that
    // never ran.
    const settled = () => journal.entries().filter((e) => e.endedAt !== undefined).length;
    const first = {
      runId: "d",
      handler: new SimHandler({}),
      journal,
      pins,
      shouldStop: () => (settled() >= 2 ? "operator paused" : undefined),
    };
    let stopped: string | null = null;
    try {
      if (wrote === "walker") await walk(source, first);
      else await runOnEngine(source, transform(source).module, { ...first, evaluate });
    } catch (e) {
      stopped = (e as { code?: string }).code ?? (e as Error).name;
    }
    ok(`the ${wrote} stops where its host asked it to`, stopped === "L5012" && journal.entries().length === 2, {
      stopped,
      entries: journal.entries().length,
    });

    // GUARDED, like the resumes above: an engine that cannot finish the resume must red one named
    // cell, not take the suite down before its summary line and turn a real red into a dead run.
    const finish = async (on: "walker" | "engine") => {
      const logs: unknown[][] = [];
      const back = { runId: "d", handler: new SimHandler({}), pins, onLog: (l: { values: readonly unknown[] }) => logs.push([...l.values]) };
      try {
        const r =
          on === "walker"
            ? await walkResume(source, journal, back as never)
            : await resumeOnEngine(source, transform(source).module, journal, { ...(back as Record<string, unknown>), evaluate } as never);
        return { logs, run: r as Awaited<ReturnType<typeof walkResume>> | null, fault: null as null | { code?: string; recorded?: unknown; supplied?: unknown } };
      } catch (e) {
        return { logs, run: null, fault: e as { code?: string; recorded?: unknown; supplied?: unknown } };
      }
    };

    // THE HALF THE SPLIT LEAVES STANDING: a paused run is finished by the engine that paused it.
    const own = await finish(wrote);
    ok(`and the ${wrote} finishes its own paused run from there`, own.fault === null && own.run !== null && j(own.logs) === j([["done", "sim.one"]]) && own.run.journal.entries().length === 3, {
      fault: own.fault === null ? null : own.fault.code,
      logs: own.logs,
      entries: own.run === null ? null : own.run.journal.entries().length,
    });

    // AND THE HALF IT TAKES AWAY, asserted rather than left to be discovered: the operational story
    // of "another host picks it up" now ends at the language boundary, and it says so by name.
    const crossed = await finish(other);
    ok(`and the ${other} refuses to finish it, naming the version that paused it and its own`, crossed.fault !== null && crossed.fault.code === "L5008" && crossed.fault.recorded === versionOf[wrote] && crossed.fault.supplied === versionOf[other] && crossed.logs.length === 0, {
      code: crossed.fault === null ? null : crossed.fault.code,
      recorded: crossed.fault === null ? null : crossed.fault.recorded,
      supplied: crossed.fault === null ? null : crossed.fault.supplied,
      dispatched: crossed.logs.length,
    });

    finished.push({ logs: own.logs, entries: own.run === null ? [] : [...own.run.journal.entries()], value: own.run === null ? undefined : own.run.value });
  }
  const [a, b] = finished as [(typeof finished)[0], (typeof finished)[0]];
  // TWO SYMMETRIC DEATHS ARE NOT AGREEMENT. A crossing whose resume throws still pushes a
  // placeholder above (empty entries, empty logs, an undefined value) so comparing two FAILED
  // crossings compares two identical nothings and passes. Measured, at 29f861c2 and with no version
  // split in play: hand both resumes a record the replaying engine does not speak and both finish
  // cells red with L5008 while this comparison printed `ok`, entries [0, 0]. The cell that carries
  // "the same journal, not the same rendering" went green BECAUSE its two subjects died together.
  //
  // So a comparison whose subjects may not exist has to say they exist FIRST. `produced` is the
  // predicate, named rather than inlined because it outlived the cell it was written for: the two
  // journals compared here are now each engine finishing its OWN paused run, since the crossing that
  // used to produce them is refused, and the hazard came across unchanged: two runs that both
  // failed to produce a journal agree perfectly. The property this carries is the one the split does
  // not touch: the same program, paused at the same place, finishes to the SAME journal on either
  // engine, entry for entry, which is what makes "the same journal" mean a journal and not a
  // rendering of one.
  const produced = (x: (typeof finished)[0]) => x.entries.length > 0 && x.logs.length > 0;
  ok(
    "and the two finished journals are the same journal, entry for entry, with two journals there to compare",
    produced(a) && produced(b) && j(a.entries) === j(b.entries) && j(a.logs) === j(b.logs) && j(a.value) === j(b.value),
    { entries: [a.entries.length, b.entries.length], logs: [a.logs.length, b.logs.length] },
  );

  // AND THE REFUSAL THAT PROTECTS IT, on both engines. A journal with recorded steps and no pins is
  // a different run wearing this one's history: the epoch would move to the resuming host and every
  // pure draw would change, and neither is a recorded fact a replay could diverge on.
  const refusals: (string | null)[] = [];
  for (const kind of ["walker", "engine"] as const) {
    const journal = new Journal({ run: "d" });
    const pins = resolvePins({ runId: "d", seed: SEED, startedAt: AT }, AT, WALKER_LANGUAGE_VERSION);
    try {
      await walk(source, { runId: "d", handler: new SimHandler({}), journal, pins });
    } catch {
      /* the first run is only here to fill the journal */
    }
    try {
      const opts = { runId: "d", handler: new SimHandler({}) };
      if (kind === "walker") await walkResume(source, journal, opts);
      else await resumeOnEngine(source, transform(source).module, journal, { ...opts, evaluate });
      refusals.push(null);
    } catch (e) {
      refusals.push((e as { code?: string }).code ?? (e as Error).name);
    }
  }
  ok("both engines refuse a journal handed back without its pins", j(refusals) === j(["L5021", "L5021"]), refusals);
}

// ---- the replay matrix: which record, on which engine, answered how ----------------------------

{
  // WHICH ENGINE MAY REPLAY A RECORD IS A FACT THE RECORD CARRIES, not one the caller supplies.
  //
  // The resumes above prove the behaviour: a journal replays on the engine that wrote it and is
  // refused by the other. What they do not say is WHY the refusal is possible: that each engine
  // stamps its own language into the record it writes, so the pin has something to disagree with
  // later. A version split whose engines both stamped the same constant would pass every cell
  // above and refuse nothing at all, which is the naive bump measured on the way here (2 suites
  // red, both of them v1 RECORDS, and every crossing still green).
  for (const engine of ["walker", "engine"] as const) {
    const source = 'await sleep("1m", { name: "s" }); log(now() > 0);';
    const journal = new Journal({ run: "m" });
    const options = { runId: "m", handler: new SimHandler({}), journal, seed: SEED, startedAt: AT };
    const r = engine === "walker" ? await walk(source, options) : await runOnEngine(source, transform(source).module, { ...options, evaluate });
    ok(`the record the ${engine} writes is stamped with the ${engine}'s own language, which is what the other one later disagrees with`, r.pins.languageVersion === versionOf[engine], {
      stamped: r.pins.languageVersion,
      expected: versionOf[engine],
    });
  }

  // A JOURNAL WITH NO ENTRIES IS A STORE, NOT A HISTORY, and it is two rules rather than one.
  //
  // `L5021` refuses a journal carrying recorded steps with NO pins, because re-resolving them would
  // make it a different run wearing this one's history, since the epoch moves to the resuming host and
  // every pure draw changes. An EMPTY journal is the opposite case: a fresh run handed somewhere to
  // write. So it must not be refused when no pins come with it, and its pins must not be re-resolved
  // when they do. Both halves on both engines, because a rule that holds on one engine and not the
  // other is exactly what this gate exists to catch.
  for (const engine of ["walker", "engine"] as const) {
    const source = 'await sleep("1m", { name: "s" }); log(now() > 0);';
    const bare = { runId: "m0", handler: new SimHandler({}), journal: new Journal({ run: "m0" }), seed: "a-seed-of-its-own", startedAt: AT };
    let fault: { code?: string } | null = null;
    let out: Awaited<ReturnType<typeof walk>> | null = null;
    try {
      out = engine === "walker" ? await walk(source, bare) : await runOnEngine(source, transform(source).module, { ...bare, evaluate });
    } catch (e) {
      fault = e as { code?: string };
    }
    // UNGRADED BY THIS CONFIG, AND NAMED RATHER THAN LEFT AS A GAP: the only mutation that breaks
    // this rule is `entries().length > 0` -> `>= 0`, and measured, it refuses every corpus run too
    // (133 reds and the run died before its summary line), so it grades a corpse rather than this
    // cell. The rule is load-bearing for the whole corpus, which is what makes a narrow mutant for
    // it impossible: every row above hands a journal and no pins.
    ok(`the ${engine} takes a journal with no entries and no pins as a fresh run's store rather than as a resume it must refuse`, fault === null && out !== null && out.journal.entries().length === 1 && out.pins.languageVersion === versionOf[engine], {
      fault: fault === null ? null : fault.code,
      entries: out === null ? null : out.journal.entries().length,
      stamped: out === null ? null : out.pins.languageVersion,
    });

    // The budget is deliberately not a default: pins that are KEPT and pins that are re-resolved
    // from the same options are otherwise identical, so the cell would pass either way and grade
    // nothing. One value no resolver would produce is what makes "kept" observable.
    const given = { ...resolvePins({ runId: "m1", seed: "a-seed-of-its-own", startedAt: AT }, AT, versionOf[engine]), stepBudget: 12_345 };
    const held = { runId: "m1", handler: new SimHandler({}), journal: new Journal({ run: "m1" }), pins: given, seed: "a-seed-of-its-own", startedAt: AT };
    let kept: Awaited<ReturnType<typeof walk>> | null = null;
    let heldFault: { code?: string } | null = null;
    try {
      kept = engine === "walker" ? await walk(source, held) : await runOnEngine(source, transform(source).module, { ...held, evaluate });
    } catch (e) {
      heldFault = e as { code?: string };
    }
    ok(`and when pins DO come with that empty journal the ${engine} keeps them rather than resolving its own`, heldFault === null && kept !== null && j(kept.pins) === j(given), {
      fault: heldFault === null ? null : heldFault.code,
      pins: { given, kept: kept === null ? null : kept.pins },
    });
  }

  // AND THE TWO ENGINES REMAIN TELLABLE APART, which is the control every dispatch cell rests on.
  //
  // A cell that watches which engine ran something is worthless the day the two become
  // indistinguishable, and it goes quiet rather than red: it keeps passing while observing
  // nothing. So the difference itself is asserted, here, outside any driver: the same program
  // charges a different number of steps on each, because a walker dispatch and a transformed-site
  // hit are different units. The numbers are printed rather than pinned: an exact count moves
  // whenever either engine's charging moves, and a cell pinned to one gets relaxed instead of read.
  {
    const source = "let n = 0; for (let i = 0; i < 5; i = i + 1) { n = n + i; } log(n);";
    const options = { runId: "m1", handler: new SimHandler({}), journal: new Journal({ run: "m1" }), seed: SEED, startedAt: AT };
    const w = await walk(source, options);
    const e = await runOnEngine(source, transform(source).module, { ...options, journal: new Journal({ run: "m1" }), evaluate });
    ok("the same program charges a different number of steps on each engine, so which one ran is observable at all", w.steps !== e.steps && w.steps > 0 && e.steps > 0, {
      walker: w.steps,
      engine: e.steps,
    });
    console.log(`  (the same loop charges ${w.steps} steps on the walker and ${e.steps} on the engine: different units, not a discrepancy)`);
  }
}

// ---- the matrix index: eight rows, and where each one is asserted ------------------------------

{
  // THE EIGHT ROWS EXIST AS CELLS, NOT AS A TABLE IN A PLAN.
  //
  // The matrix spans two packages because its subject does: rows about a record meeting an ENGINE
  // are here, and rows about a record meeting the DISPATCHER can only be in the runtime suite:
  // `implementations/runtime` depends on this package, never the other way round, so a lang suite
  // cannot drive the driver. Splitting them and citing across is what keeps one index authoritative
  // without a second file asserting the same law twice.
  //
  // The citation is CHECKED rather than written down. A row list in a comment is a promise that goes
  // stale the first time a cell is renamed, and an unchecked list is one more check that
  // could not fail. So each row names the exact sentence that carries it, this suite proves its own
  // rows printed, and the driver rows are looked up in the runtime suite's source. That does couple
  // the two files: renaming a cell there reds this cell here. Deliberately: an index whose entries
  // can vanish silently is not an index, and a rename that has to be made in two places is a rename
  // someone noticed.
  const HERE = "here";
  const DRIVER = "implementations/runtime/smoke/run-driver.smoke.ts §12";
  const MATRIX: readonly (readonly [string, string, readonly string[]])[] = [
    ["1. a v1 record with entries, on the walker: it resumes", HERE, ["the walker resumes the journal it wrote itself, reading it rather than dispatching: sleep and the run clock"]],
    ["2. a v1 record with entries, on the engine host: refused L5008", HERE, ["and the engine refuses that journal by name, naming the version that wrote it and its own: sleep and the run clock"]],
    ["3. a v2 record with entries, on the walker: refused L5008, the defence behind the dispatch, for a caller who reaches past it", HERE, ["and the walker refuses that journal by name, naming the version that wrote it and its own: sleep and the run clock"]],
    ["4. a v2 record with entries, on the engine host: it resumes", HERE, ["the engine resumes the journal it wrote itself, reading it rather than dispatching: sleep and the run clock"]],
    ["5. a record at a version no engine here serves, one naming none at all, and one whose version is not even a string, at the driver: released (L5023, or MALFORMED by its own name), run untouched", DRIVER, [
      "a record no engine here serves is RELEASED, not failed and not thrown",
      "and it is refused by name, L5023",
      "and the refusal names both the version it met and the set this build serves",
      "and the run was not touched: the refusal came before the activation, so only the first holder's is there",
      "a record that names no language version at all is refused the same way",
      "and the refusal says the record names none, rather than interpolating the missing value",
      "a record whose languageVersion is a number is refused as MALFORMED, not as an unserved version",
      "and the refusal names the type it met rather than interpolating it into a version claim",
    ]],
    ["6. a journal with no entries, on either engine: a store, not a resume, and its pins are its own", HERE, [
      "the walker takes a journal with no entries and no pins as a fresh run's store rather than as a resume it must refuse",
      "and when pins DO come with that empty journal the walker keeps them rather than resolving its own",
    ]],
    ["7. which ARM ran, observed through the dispatcher: a v2 record resumes on its engine, a v1 spec passes the table, and the step units disagree", DRIVER, [
      "a record the engine wrote resumes through the dispatcher on the engine that wrote it",
      "while the same spec at a version this build DOES serve gets past the table",
      "and it charges steps in the engine's own units: the same source, walked in-process, counts differently",
    ]],
    ["8. a fresh run at the driver: stamped with the compiled engine it dispatched to, not the walker", DRIVER, [
      "a fresh run completes on the engine this build serves",
      "and it is stamped with the version of the ENGINE that ran it, not the walker's",
    ]],
  ];

  // Row 7's other half is the one only this package can own: the same v2 record forced onto the
  // walker's own entry point answers L5008 where the dispatcher RESUMES it, and the disagreement
  // between refusal and resume IS the arm observation. That is row 3's cell, cited twice on
  // purpose. (While the table served only the walker, the dispatcher's side of this disagreement
  // was L5023; the day the engine joined the table it became the resume, exactly as the old cell's
  // own comment said it would.)
  // AND THE ROW SET IS CHECKED BEFORE THE CITATIONS ARE. Both cells below are satisfied by an EMPTY
  // matrix: drop a row and every remaining citation still resolves, so the index shrinks in silence
  // and the row nobody asserts is the row that stops being true. The ordinals are the guard: they
  // are what a dropped row cannot fake, and they are why the labels are numbered at all.
  const misnumbered = MATRIX.map(([label], i) => [i, label] as const).filter(([i, label]) => !label.startsWith(`${i + 1}. `));
  ok("the index carries all eight rows, in order, and none of them can be dropped quietly", MATRIX.length === 8 && misnumbered.length === 0, {
    rows: MATRIX.length,
    misnumbered: misnumbered.map(([i, label]) => `slot ${i + 1}: ${label}`),
  });

  const mine = MATRIX.filter(([, where]) => where === HERE).flatMap(([, , cells]) => cells);
  const missingHere = mine.filter((c) => !CELLS.includes(c));
  ok("every row this suite owns is a sentence this suite printed", missingHere.length === 0, missingHere);

  // THE DISPATCHER HALF READS A SEAM FILE, NOT THE OTHER SUITE'S SOURCE. Containment in source text
  // was satisfied by a sentence that merely APPEARS: a commented-out call, a cell behind a dead
  // condition, or the sentence quoted in a comment all passed it. Measured rather than reasoned - a
  // cited call commented out left this cell green while printing that every row resolved. So the two
  // halves asked different questions: `CELLS` records EXECUTION, source text records spelling.
  //
  // The division now: the runtime suite owns "every sentence in this list is a cell THIS RUN
  // executed, exactly once", which is the half only that process can see. This file owns "the list
  // and my rows name the same sentences" - SET EQUALITY, both directions, because containment either
  // way leaves a hole and the one the other side cannot see is a row added HERE whose sentence never
  // reached the list. Neither cell can be satisfied by a quotation, and the seam is a parsed artefact
  // rather than a regex over someone else's TypeScript.
  const seam = JSON.parse(readFileSync(new URL("../../../implementations/runtime/smoke/indexed-cells.json", import.meta.url), "utf8")) as {
    suite: string;
    cells: readonly string[];
  };
  ok("the seam file this half trusts is the one the dispatcher's own suite writes", seam.suite.endsWith("run-driver.smoke.ts"), seam.suite);
  const theirs = MATRIX.filter(([, where]) => where === DRIVER).flatMap(([, , cells]) => cells);
  const twice = theirs.filter((c, i) => theirs.indexOf(c) !== i);
  const unlisted = theirs.filter((c) => !seam.cells.includes(c));
  const uncited = seam.cells.filter((c) => !theirs.includes(c));
  ok("the dispatcher rows and that suite's own list name the same sentences, each exactly once", twice.length === 0 && unlisted.length === 0 && uncited.length === 0, {
    twice,
    unlisted,
    uncited,
  });
  console.log(`  (${MATRIX.length} matrix rows: ${mine.length} cells here, ${theirs.length} matched to the runtime suite's list of ${seam.cells.length}, set-equal)`);
}

// ---- every program in every list is a program, and does something -------------------------------

{
  // AN INVALID PROGRAM AGREES PERFECTLY ON BOTH ARMS. Two of these were caught this way: `ask` takes
  // its options as the SECOND argument and a `notify` fact is a bounded decision record, so two
  // corpus entries were refused by the validator identically on the walker and on the engine, and
  // their cells were green over nothing. The validator is the corpus's own gate now.
  const every = [...CORPUS, ...DIVERGENT.map(([n, src, sc]) => [n, src, sc] as const), ...HELD.map(([n, src, sc]) => [n, src, sc] as const), ...RESUMABLE];
  const invalid: string[] = [];
  for (const [name, source] of every) {
    try {
      validate(source);
    } catch (e) {
      invalid.push(`${name}: ${((e as { errors?: { code: string }[] }).errors ?? []).map((x) => x.code).join(",") || String(e).slice(0, 60)}`);
    }
  }
  ok("every program in every list is one the validator admits", invalid.length === 0, invalid);
  console.log(`  (${every.length} programs validated across the corpus, the divergences, the holds and the crossings)`);

  // AND EACH ONE IS OBSERVABLE. A program that logs nothing, journals nothing and refuses nothing
  // compares equal for the same reason an invalid one does.
  const silent: string[] = [];
  for (const [name, source, script] of CORPUS) {
    const w = await arm("walker", source, script);
    if (w.logs.length === 0 && w.entries.length === 0 && w.error === null) silent.push(name);
  }
  ok("every corpus program logs, journals or refuses something", silent.length === 0, silent);
}

// ---- the free surface, counted against its own table --------------------------------------------

{
  // THE UNIVERSE COMES FROM THE TABLE, NOT FROM THE CORPUS. A coverage claim whose universe is the
  // thing being covered is always complete. So the set is `primitives.ts`'s own, and a name added
  // there reds this cell until a program reaches it on both engines.
  //
  // Names are collected as identifiers the source spells. That over-counts a program that declares
  // a local of the same name, which none of these do, and the direction of the error is the one
  // that matters here: it can only make the cell pass, so the list below is checked to empty rather
  // than trusted to be right.
  const spelled = new Set<string>();
  const collect = (n: unknown): void => {
    if (Array.isArray(n)) return void n.forEach(collect);
    if (n === null || typeof n !== "object") return;
    const node = n as Record<string, unknown>;
    if (node.type === "Identifier" && typeof node.name === "string") spelled.add(node.name);
    for (const [k, v] of Object.entries(node)) if (k !== "type") collect(v);
  };
  for (const [, source] of [...CORPUS, ...HELD.map(([n, src]) => [n, src] as const)]) {
    collect(parse(source, { ecmaVersion: 2023, sourceType: "module", allowAwaitOutsideFunction: true }));
  }
  const table = [...BUILTINS, ...Object.keys(PURE_PRIMITIVES), ...Object.keys(EVENT_CONSTRUCTORS), ...Object.keys(PRIMITIVES)];
  const missing = table.filter((n) => !spelled.has(n)).sort();
  ok("every free name the language has is reached by a program in the corpus", missing.length === 0, missing);
  console.log(`  (${table.length} free names in the table, ${table.length - missing.length} reached)`);
}

// ---- the gate's own coverage, derived from the tables rather than remembered ---------------------

{
  // WHAT THIS GATE DOES NOT REACH, MECHANIZED. `transform.smoke` derives its universe from
  // `syntax.ts` and reds on an unreached node type; this suite imported neither table, so its own
  // coverage was a number somebody had measured once. Both halves are derived here, and the second
  // is the stronger one: a kind counts as reached only when an ENGINE run of a corpus program
  // actually WROTE it to the journal, which spelling a primitive's name in a program that never
  // reaches the call does not do.
  const spelledTypes = new Set<string>();
  const types = (n: unknown): void => {
    if (Array.isArray(n)) return void n.forEach(types);
    if (n === null || typeof n !== "object") return;
    const node = n as Record<string, unknown>;
    if (typeof node.type === "string") spelledTypes.add(node.type);
    for (const [k, v] of Object.entries(node)) if (k !== "type" && k !== "start" && k !== "end") types(v);
  };
  for (const [, source] of CORPUS) types(parse(source, { ecmaVersion: 2023, sourceType: "module", allowAwaitOutsideFunction: true }));
  const missingTypes = [...ADMITTED_NODES].filter((t) => !spelledTypes.has(t));
  ok("the corpus reaches every node type the validator admits", missingTypes.length === 0, missingTypes);

  const kinds = [...new Set([...EFFECT_KINDS, ...Object.entries(PRIMITIVES).filter(([, spec]) => spec.scope !== null).map(([n]) => n)])];
  const missingKinds = kinds.filter((k) => !reachedKinds.has(k));
  ok("and a corpus program journals every kind the engine can write", missingKinds.length === 0, missingKinds);
  console.log(`  (${ADMITTED_NODES.length} admitted node types and ${kinds.length} journal kinds, each reached by a corpus program the engine ran)`);
}

// ---- and the surface that holds the compartment closed, over THIS corpus ------------------------

{
  // MEASURED IN THE SHIPPED COMPARTMENT, and it changes what this is worth: inside SES an unbound
  // READ evaluates to `undefined` and throws nothing (the scope proxy answers `has` for every name)
  // while an unbound WRITE still refuses. So the host's loud free-identifier clause is
  // a backstop for the write half only, and what holds the read half closed is that the emitted
  // module has no free identifier to begin with.
  //
  // `transform.smoke` asserts that over ITS corpus, which is a list written to reach every node
  // type. This one is the list of programs the gate actually RUNS, and it is five times the size;
  // a shape that only lives here would have had nothing checking it. The resolver is shared with
  // that suite, where a positive control requires it to name a free name that does exist.
  //
  // AND IT WALKS EVERY LIST THE GATE RUNS, not just the corpus. It used to iterate `CORPUS` alone
  // while this comment claimed the wider set: a sentence naming a universe its loop did not walk,
  // which is the shape that hides a gap rather than reporting one. The divergences and the
  // crossings are transformed and executed on the engine exactly as corpus rows are, so a free
  // identifier in one of them is the same silent read, and the twelve of them were outside the only
  // check that can see it. Widening cost nothing and found nothing: latent, not live, and said
  // that way rather than as a fix that caught something.
  const RAN = [
    ...CORPUS.map(([n, src]) => [n, src] as const),
    ...DIVERGENT.map(([n, src]) => [n, src] as const),
    ...HELD.map(([n, src]) => [n, src] as const),
    ...RESUMABLE.map(([n, src]) => [n, src] as const),
  ];
  const open: string[] = [];
  for (const [name, source] of RAN) {
    // A program the transform REFUSES emits no module at all. Every row here transforms cleanly
    // when the emitter is right, so a refusal is a defect in the emitter — and it must land in
    // this cell as a row, not kill the suite between the corpus cells and their summary line.
    try {
      const free = unbound(parseModule(transform(source).module));
      if (free.length > 0) open.push(`${name}: ${free.join(",")}`);
    } catch (e) {
      open.push(`${name}: did not transform (${(e as Error).message.slice(0, 80)})`);
    }
  }
  ok("every program the gate runs emits a module with no free identifier, which is what the compartment cannot catch", open.length === 0, open);
  console.log(`  (${RAN.length} emitted modules resolved across the corpus, the divergences, the holds and the crossings, ${open.length} with a free identifier)`);
}

// ---- the mutation config, audited against the cells this suite prints --------------------------

/**
 * The same instrument the surface suite carries, over this suite's own config.
 *
 * `expectRed` is matched as a SUBSTRING of the run's output, which fails toward confidence three
 * ways and did, all three in these two configs: a sentence left behind by a renamed cell grades
 * WRONG-RED at run time; a sentence that is a PREFIX of a sibling can report a kill off the wrong
 * cell; and a sentence that is a THROW MESSAGE rather than a cell grades a crash as a kill. Exactly
 * one printed cell per aim catches all three. Cells are recorded whether they passed or FAILED,
 * because this suite counts rather than exits, and an aim naming a cell that fails is still an aim
 * naming a cell, and the alternative would make this red for the wrong reason on a real divergence.
 */
{
  const cfg = JSON.parse(readFileSync(new URL("./mutations/transform-differential.json", import.meta.url), "utf8")) as {
    suite: unknown;
    mutations: { name: string; expectRed: string }[];
  };
  const suites = parseSuiteSources(
    fileURLToPath(new URL("../../../", import.meta.url)),
    "packages/lang/smoke/mutations/transform-differential.json",
    cfg.suite,
  );
  ok("the config audited here is the one that names this suite", suites.includes("packages/lang/smoke/differential.smoke.ts"), suites);
  // THIS CELL COUNTS ITSELF, and it has to: a config may aim a mutant at the audit, and the audit's
  // own name is not in `CELLS` yet when it runs, since `ok` records after it decides. Left out, an aim at
  // this cell reads as a stale sentence and the audit reds over its own existence.
  const AUDIT = "every mutation's expectRed names exactly one cell this suite printed";
  const known = [...CELLS, AUDIT];
  const wrong = cfg.mutations
    .map((m) => ({ m, hits: known.filter((c) => c.includes(m.expectRed)).length }))
    .filter(({ hits }) => hits !== 1)
    .map(({ m, hits }) => `${m.name}: ${hits} printed cell(s) match ${JSON.stringify(m.expectRed)}`);
  ok(AUDIT, wrong.length === 0, wrong);
  console.log(`  (${cfg.mutations.length} expectRed strings audited against ${CELLS.length} printed cells)`);
}

console.log(`\ndifferential.smoke: ${pass + failures.length} cells, ${pass} passed, ${failures.length} failed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  FAILED: ${f}`);
  process.exitCode = 1;
}
