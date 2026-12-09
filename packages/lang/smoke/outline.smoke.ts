/**
 * The outline: does it list what the program writes, where the run will journal it?
 *
 * An outline that reads the source separately from the interpreter can drift from it and still look
 * right line by line, the failure the dry run's suite names. So the central test (section 1) does
 * not compare the outline with a hand-written tree. It RUNS the same program and requires every
 * step the run journals to have a place on the outline: same kind, same name, under the same
 * scopes and branches. The sections after it pin what a reader of the outline relies on: where the
 * source cannot say (a computed name, a run-supplied branch key), and what it says about the
 * program's own branching and repeating.
 */
import { outline, type OutlineStep } from "../src/outline.js";
import { run } from "../src/interpret.js";
import { journalEntryKeyString } from "../src/journal.js";
import { LangErrors } from "../src/errors.js";
import { SimHandler, type SimScript } from "../src/sim.js";

let pass = 0;
const ok = (name: string, cond: boolean, extra?: unknown) => {
  if (!cond) throw new Error(`FAIL: ${name}${extra !== undefined ? ` - ${JSON.stringify(extra)}` : ""}`);
  pass++;
  console.log(`  ok ${name}`);
};

/** Every effect and every scope, a choice, an error arm, a loop and a helper. */
const PROGRAM = `
const me = await participant({ name: "owner-session" })
const planner = await spawn("planner")
await ask(planner, { name: "plan", schema: { steps: "array" } })
const gate = await checkpoint("approve-plan", "Approve the plan?", { timeout: "4h", onExpiry: "proceed" })
if (gate.status === "resolved") {
  await notify([planner], { decision: "approve-plan", outcome: gate.status })
} else {
  await turn(planner, { name: "replan" })
}

async function settle(builder) {
  return await race({
    reply: () => wait(replied(builder), { name: "reply", timeout: "20m" }),
    died: () => wait(down(builder), { name: "died", timeout: "1h" }),
    giveUp: () => sleep("45m"),
  }, { name: "settle" })
}

const prs = [{ id: "pr-11" }, { id: "pr-12" }]
await fanOut(prs, async (pr) => {
  const builder = await spawn("builder", { worktree: pr.id })
  await monitor(builder, { name: "watch" })
  try {
    await turn(builder, { name: "build", deadline: "30m" })
  } catch (e) {
    await notify([planner], { decision: "build", outcome: "failed" }, { name: "report-failure" })
    return "failed"
  }
  return (await settle(builder)).index
}, { name: "build-all", key: (pr) => pr.id })

await conclave([planner, me], async (room) => {
  await turn(planner, { name: "open-review" })
  return await wait(idle(room, "10m"), { name: "quiet", timeout: "1h" })
}, { name: "review-room" })

await waitUntil(async () => {
  const s = await ask(planner, { name: "ci-status", schema: { state: "string" } })
  return s.state === "pending" ? null : s
}, { name: "ci-green", every: "5m", deadline: "1h" })

await once(async () => await ask(planner, { name: "publish", schema: { version: "string" } }), { name: "publish-once" })

let soaks = 0
while (soaks < 2) {
  await sleep("10m", { name: "soak" })
  soaks += 1
}

await parallel([
  () => turn(planner, { name: "smoke" }),
  async () => { await sleep("2m"); return await turn(me, { name: "docs-check" }) },
], { name: "final-checks" })
`;

const SCRIPT: SimScript = {
  turns: { build: { status: "done" }, "open-review": { status: "done" }, smoke: { status: "done" }, "docs-check": { status: "done" } },
  asks: { plan: { steps: ["build"] }, "ci-status": [{ state: "pending" }, { state: "green" }], publish: { version: "1.4.0" } },
  checkpoints: { "approve-plan": { status: "resolved", value: true, by: "owner" } },
  events: { reply: [{ ok: true }], died: null, quiet: { quiet: true } },
  faults: [{ at: "/fanOut:build-all#0/b:pr-12/turn:build#0", kind: "failed", code: "L4001", message: "turn budget spent" }],
};

/** A choice and a loop open no scope: their steps are keyed where the choice or the loop stands. */
const keyed = (steps: readonly OutlineStep[]): OutlineStep[] =>
  steps.flatMap((s) => (s.kind === "choice" || s.kind === "loop" ? (s.branches ?? []).flatMap((b) => keyed(b.steps)) : [s]));
const all = (steps: readonly OutlineStep[]): OutlineStep[] => steps.flatMap((s) => [s, ...(s.branches ?? []).flatMap((b) => all(b.steps))]);
const named = (steps: readonly OutlineStep[], kind: string, name: string | null): OutlineStep[] => all(steps).filter((s) => s.kind === kind && s.name === name);

/** The outline step a journal key lands on, or undefined when the outline has no place for it. */
function placeOf(tree: readonly OutlineStep[], key: string): OutlineStep | undefined {
  const parts = key.split("/").slice(1);
  let space = keyed(tree);
  for (let i = 0; i < parts.length; i += 2) {
    const [kind, name = ""] = parts[i]!.slice(0, parts[i]!.lastIndexOf("#")).split(":");
    const site = space.find((s) => s.kind === kind && (s.name === null || s.name === name));
    if (site === undefined || i + 1 === parts.length) return site;
    const branchKey = parts[i + 1]!.slice(2);
    const branch = site.branches?.find((b) => b.key === branchKey) ?? site.branches?.find((b) => b.key === null);
    if (branch === undefined) return undefined;
    space = keyed(branch.steps);
  }
  return undefined;
}

// ---- 1. every step a real run journals has a place on the outline ----------------------------
{
  const tree = outline(PROGRAM);
  const real = await run(PROGRAM, { runId: "outline", handler: new SimHandler(SCRIPT) });
  const keys = [...new Set(real.journal.entries().map(journalEntryKeyString))];
  const placed = new Set<OutlineStep>();
  const lost = keys.filter((key) => {
    const site = placeOf(tree, key);
    if (site !== undefined) placed.add(site);
    return site === undefined;
  });
  ok("the run journalled all ten effects and all five scopes", new Set(real.journal.entries().map((e) => e.kind)).size === 15, [...new Set(real.journal.entries().map((e) => e.kind))]);
  ok(`each of the run's ${keys.length} step keys lands on an outline step`, keys.length === 31 && lost.length === 0, { keys: keys.length, lost });
  const unreached = all(tree).filter((s) => s.kind !== "choice" && s.kind !== "loop" && !placed.has(s)).map((s) => `${s.kind}:${s.name}`);
  ok("the only outline step the run did not reach is the arm it did not take", unreached.join() === "turn:replan", unreached);
}

// ---- 2. scopes and their branches ------------------------------------------------------------
{
  const tree = outline(PROGRAM);
  const branches = (kind: string, name: string) => named(tree, kind, name)[0]!.branches!.map((b) => b.key);
  ok("a record of branches is keyed by its field names, in source order", branches("race", "settle").join() === "reply,died,giveUp");
  ok("a list of branches is keyed by index", branches("parallel", "final-checks").join() === "0,1");
  ok("a fan-out's branch key is the run's", branches("fanOut", "build-all").length === 1 && branches("fanOut", "build-all")[0] === null);
  ok("a waitUntil's probe is listed under a branch the run numbers", branches("waitUntil", "ci-green")[0] === null && named(tree, "ask", "ci-status").length === 1);
  ok("a conclave and a once run one body, keyed `in`", branches("conclave", "review-room").join() === "in" && branches("once", "publish-once").join() === "in");
  ok("a helper's steps are listed where it is called", named(tree, "fanOut", "build-all")[0]!.branches![0]!.steps.some((s) => s.kind === "race" && s.name === "settle"));
  ok("a step carries its source line", named(tree, "participant", "owner-session")[0]!.line === 2 && named(tree, "race", "settle")[0]!.line === 13);
}

// ---- 3. the program's own branching and repeating ---------------------------------------------
{
  const tree = outline(PROGRAM);
  const choice = named(tree, "choice", 'gate.status === "resolved"')[0]!;
  ok("an if lists both arms", choice.branches!.map((b) => `${b.key}:${b.steps.map((s) => s.name).join("+")}`).join() === "then:,else:replan", choice);
  const caught = named(tree, "choice", "catch")[0]!;
  ok("a catch is an arm taken on error", caught.branches!.length === 1 && caught.branches![0]!.key === "on error" && caught.branches![0]!.steps[0]!.name === "report-failure");
  const loop = named(tree, "loop", "soaks < 2")[0]!;
  ok("a loop lists its body once", loop.branches!.length === 1 && loop.branches![0]!.steps.map((s) => `${s.kind}:${s.name}`).join() === "sleep:soak");
  ok("a branch with no step in it is not listed", all(outline(`let n = 0\nif (n > 1) { n = 2 }\nfor (const i of [1, 2]) { n += i }\nawait sleep("1m")`)).map((s) => s.kind).join() === "sleep");
  const tern = outline(`const a = await spawn("a")\nconst r = (await turn(a, { name: "t" })).status === "done" ? await ask(a, { name: "yes", schema: {} }) : await ask(a, { name: "no", schema: {} })`);
  ok("a conditional expression is a choice, after the steps in its test", tern.map((s) => `${s.kind}:${s.name}`).join() === 'spawn:a,turn:t,choice:(await turn(a, { name: "t" })).status === "done"' && tern[2]!.branches!.map((b) => b.steps[0]!.name).join() === "yes,no", tern);
}

// ---- 4. where the source cannot say -----------------------------------------------------------
{
  const tree = outline(`
const who = "builder-" + run().id
const a = await spawn(who)
const b = await spawn({ persona: "reviewer", model: "m" })
await sleep("1m")
const pause = { name: "later" }
await sleep("2m", pause)
const branches = { x: () => turn(b, { name: "x" }) }
await parallel(branches, { name: "held" })
await race({ y: () => turn(b, { name: "y" }), ...branches }, { name: "spread" })
const each = [1, 2].map(async (n) => await turn(a, { name: "each" }))
`);
  const line = tree.map((s) => `${s.kind}:${s.name}`);
  ok("a computed persona is null, and a persona record names the spawn", line[0] === "spawn:null" && line[1] === "spawn:reviewer", line);
  ok("a step written without a name has the empty name", line[2] === "sleep:");
  ok("a name inside a bag held in a variable is null", line[3] === "sleep:null", line);
  ok("branches held in a variable are the run's", line[4] === "parallel:held" && JSON.stringify(tree[4]!.branches) === '[{"key":null,"steps":[]}]', tree[4]);
  ok("a spread adds branches the run names, beside the written ones", tree[5]!.branches!.map((b) => `${b.key}:${b.steps.length}`).join() === "y:1,null:0", tree[5]);
  ok("a function handed to a method repeats as often as the method calls it", line[6] === "loop:[1, 2].map" && tree[6]!.branches![0]!.key === "each call" && tree[6]!.branches![0]!.steps[0]!.name === "each", tree[6]);
}

// ---- 5. it is the validator's program, or nothing ---------------------------------------------
{
  let refused: unknown;
  try { outline(`await turn(nobody, { name: "x" })`); } catch (e) { refused = e; }
  ok("a program the validator refuses has no outline", refused instanceof LangErrors);
  const again = `async function again(a, n) { await turn(a, { name: "go" }); if (n > 0) { await again(a, n - 1) } }\nconst a = await spawn("a")\nawait again(a, 2)`;
  ok("a helper that calls itself is listed once", named(outline(again), "turn", "go").length === 1);
}

console.log(`\noutline: ${pass} checks passed`);
