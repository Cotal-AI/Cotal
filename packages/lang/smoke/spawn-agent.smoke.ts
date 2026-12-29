/**
 * `spawn` names the agent program of its seat.
 *
 * The key must pass the validator, reach the host's spawn effect, and be part of the step's identity
 * when present. A spawn that omits it must keep the input hash it recorded before the key existed, or
 * every recorded spawn step diverges on resume.
 *
 * Cells are counted rather than thrown, so one red cell does not hide the others.
 */
import { run, resume, RunDivergence } from "../src/interpret.js";
import { validate } from "../src/grammar.js";
import { digest } from "../src/keys.js";
import { SimHandler } from "../src/sim.js";
import type { EffectContext, EffectHandler } from "../src/effects.js";
import { emitSentinel } from "@cotal-ai/smoke-kit";

let passed = 0;
let failed = 0;
const c = (name: string, cond: boolean, extra?: unknown): void => {
  if (cond) passed++;
  else {
    failed++;
    console.log(`  FAIL: ${name}${extra !== undefined ? ` - ${JSON.stringify(extra)}` : ""}`);
  }
};

const INLINE = `{ name: "p", prompt: "You check." }`;
const program = (bag: string, persona = `"p"`): string => `await spawn(${persona}, { ${bag} });\n`;
const outcome = <T>(p: Promise<T>): Promise<T | { error: { code?: string; message?: string } }> =>
  p.catch((error: unknown) => ({ error: error as { code?: string; message?: string } }));

const capturing = (): { handler: EffectHandler; requests: Record<string, unknown>[] } => {
  const requests: Record<string, unknown>[] = [];
  const inner = new SimHandler({});
  const handler = {
    ...inner,
    now: () => inner.now(),
    spawn: async (req: Record<string, unknown>, ctx: EffectContext) => {
      requests.push(req);
      return (inner as unknown as { spawn: (r: unknown, c: EffectContext) => Promise<unknown> }).spawn(req, ctx);
    },
  } as unknown as EffectHandler;
  return { handler, requests };
};

const hashOf = async (runId: string, bag: string, persona?: string): Promise<string | undefined> => {
  const r = await outcome(run(program(bag, persona), { runId, handler: new SimHandler({}) }));
  return "error" in r ? undefined : r.journal.entries().find((e) => e.kind === "spawn")?.inputHash;
};

// ---- the validator and the host's spawn effect ---------------------------------------------------

{
  let refused: { code?: string } | undefined;
  try {
    validate(program(`name: "a", agent: "codex"`));
  } catch (e) {
    refused = (e as { errors?: { code?: string }[] }).errors?.[0] ?? (e as { code?: string });
  }
  c("the validator accepts agent on spawn", refused === undefined, refused);
}

for (const [what, persona] of [["a saved persona", `"p"`], ["an inline persona", INLINE]] as const) {
  const { handler, requests } = capturing();
  const r = await outcome(run(program(`name: "a", agent: "codex"`, persona), { runId: "sa-named", handler }));
  c(`a spawn of ${what} that names a program reaches the host with it`, requests[0]?.agent === "codex",
    { req: requests[0], r: "error" in r ? r.error.message : "ok" });
}

{
  const { handler, requests } = capturing();
  await outcome(run(program(`name: "a"`), { runId: "sa-none", handler }));
  c("a spawn that names none sends no key", requests[0] !== undefined && !("agent" in requests[0]), requests[0]);
}

// ---- identity: absent contributes nothing, present is hashed --------------------------------------

{
  const recorded = digest({ persona: "p", model: null, variant: null, worktree: null, role: null, join: [] });
  const none = await hashOf("sa-h-none", `name: "a"`);
  c("a spawn that names none hashes the six-key object it hashed before the key existed", none === recorded, { none, recorded });
  const codex = await hashOf("sa-h-codex", `name: "a", agent: "codex"`);
  const other = await hashOf("sa-h-other", `name: "a", agent: "opencode"`);
  c("two programs give two hashes, and neither is the one without the key",
    codex !== undefined && other !== undefined && codex !== other && codex !== recorded && other !== recorded, { codex, other, recorded });
  const inline = await hashOf("sa-h-inline", `name: "a"`, INLINE);
  const inlineCodex = await hashOf("sa-h-inline-codex", `name: "a", agent: "codex"`, INLINE);
  c("the program is hashed beside an inline persona too", inline !== undefined && inlineCodex !== undefined && inline !== inlineCodex, { inline, inlineCodex });
}

// ---- resume ---------------------------------------------------------------------------------------

for (const [what, before, after, diverges] of [
  ["another program", `name: "a", agent: "codex"`, `name: "a", agent: "opencode"`, true],
  ["the program removed", `name: "a", agent: "codex"`, `name: "a"`, true],
  ["a program added to a step recorded without one", `name: "a"`, `name: "a", agent: "codex"`, true],
  ["the same program", `name: "a", agent: "codex"`, `name: "a", agent: "codex"`, false],
] as const) {
  const live = await outcome(run(program(before), { runId: "sa-resume", handler: new SimHandler({}) }));
  let thrown: unknown = "the first drive failed";
  if (!("error" in live))
    thrown = await resume(program(after), live.journal, { runId: "sa-resume", pins: live.pins, handler: new SimHandler({}) })
      .then(() => undefined, (e: unknown) => e);
  const l5001 = thrown instanceof RunDivergence && thrown.message.startsWith("L5001 ");
  c(diverges ? `a resume with ${what} is refused with L5001` : `a resume with ${what} replays`, diverges ? l5001 : thrown === undefined, String(thrown));
}

console.log(`spawn-agent.smoke: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
process.exitCode = failed === 0 ? 0 : 1;
