/**
 * `spawn` names the agent type and its launch options, as `cotal_spawn` does.
 *
 * Both keys must be accepted by the validator, reach the host's spawn effect, and be part of the
 * step's identity when present. A spawn that names neither must keep the input hash it recorded
 * before the keys existed, or every recorded spawn step diverges on resume.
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

const OPTIONS = `{ model_reasoning_effort: "high" }`;
const program = (bag: string): string => `await spawn("p", { ${bag} });\n`;
const outcome = <T>(p: Promise<T>): Promise<T | { error: { code?: string; message?: string; name?: string } }> =>
  p.catch((error: unknown) => ({ error: error as { code?: string; message?: string; name?: string } }));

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

const hashOf = async (runId: string, bag: string): Promise<string | undefined> => {
  const r = await outcome(run(program(bag), { runId, handler: new SimHandler({}) }));
  return "error" in r ? undefined : r.journal.entries().find((e) => e.kind === "spawn")?.inputHash;
};

// ---- the validator accepts both keys ------------------------------------------------------------

{
  let refused: { code?: string } | undefined;
  try {
    validate(program(`name: "a", agent: "codex", launchOptions: ${OPTIONS}`));
  } catch (e) {
    refused = (e as { errors?: { code?: string }[] }).errors?.[0] ?? (e as { code?: string });
  }
  c("the validator accepts agent and launchOptions on spawn", refused === undefined, refused);
}

// ---- both keys reach the host's spawn effect, and only when named --------------------------------

{
  const { handler, requests } = capturing();
  const r = await outcome(run(program(`name: "a", agent: "codex", launchOptions: ${OPTIONS}`), { runId: "sa-both", handler }));
  const req = requests[0];
  c("a spawn naming an agent reaches the host with that agent", req?.agent === "codex", { req, r: "error" in r ? r.error.message : "ok" });
  c("and its launchOptions", JSON.stringify(req?.launchOptions) === JSON.stringify({ model_reasoning_effort: "high" }), req);
}

{
  const { handler, requests } = capturing();
  await outcome(run(program(`name: "a"`), { runId: "sa-none", handler }));
  const req = requests[0];
  c("a spawn naming neither sends neither key", req !== undefined && !("agent" in req) && !("launchOptions" in req), req);
}

// ---- identity: absent contributes nothing, present is hashed -------------------------------------

{
  const legacy = digest({ persona: "p", model: null, variant: null, worktree: null, role: null, join: [] });
  const none = await hashOf("sa-h-none", `name: "a"`);
  c("a spawn naming neither hashes the six-key object it hashed before the keys existed", none === legacy, { none, legacy });

  const codex = await hashOf("sa-h-codex", `name: "a", agent: "codex"`);
  const other = await hashOf("sa-h-other", `name: "a", agent: "opencode"`);
  c("a present agent is hashed: two agent types give two hashes, and neither is the legacy hash",
    codex !== undefined && other !== undefined && codex !== other && codex !== legacy && other !== legacy, { codex, other, legacy });

  const high = await hashOf("sa-h-high", `name: "a", launchOptions: ${OPTIONS}`);
  const low = await hashOf("sa-h-low", `name: "a", launchOptions: { model_reasoning_effort: "low" }`);
  c("present launchOptions are hashed: two option sets give two hashes, and neither is the legacy hash",
    high !== undefined && low !== undefined && high !== low && high !== legacy && low !== legacy, { high, low, legacy });
}

{
  const live = await outcome(run(program(`name: "a", agent: "codex"`), { runId: "sa-resume", handler: new SimHandler({}) }));
  let diverged: unknown;
  if (!("error" in live)) {
    diverged = await resume(program(`name: "a", agent: "opencode"`), live.journal, { runId: "sa-resume", pins: live.pins, handler: new SimHandler({}) })
      .then(() => undefined, (e: unknown) => e);
  }
  c("editing the agent on a resumed run diverges", diverged instanceof RunDivergence, "error" in live ? live.error.message : String(diverged));
}

console.log(`spawn-agent.smoke: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
process.exitCode = failed === 0 ? 0 : 1;
