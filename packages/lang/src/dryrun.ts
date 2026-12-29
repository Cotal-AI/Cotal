/**
 * Dry run: simulate a program and report what it WOULD do, before it does it. `plan` before
 * `apply`.
 *
 * The report is built by wrapping any {@link EffectHandler} in a recorder rather than by teaching
 * the simulator to describe itself. That matters for a reason beyond tidiness: the recorder sees
 * exactly what the interpreter hands a handler, so a dry run cannot describe a program differently
 * from the way it would be executed. A reporter that reads the source separately can drift from the
 * runtime; this one is downstream of the same call.
 *
 * It also means the recorder works over the production handler, which is what makes "the run I
 * dry-ran is the run I got" checkable later rather than promised now.
 *
 * What a dry run answers: which effects run and in what order, which agents get spawned and on what
 * permits, and which checkpoints a human will be asked to sit in front of. That last one is the
 * point of the feature. A program that quietly stops on a checkpoint at 3am is a fact worth having
 * before the run starts, not after.
 */

import { run } from "./interpret.js";
import { SimHandler, type SimScript } from "./sim.js";
import { simScopeFaults } from "./sim-scope-faults.js";
import { stepKeyString } from "./keys.js";
import { EFFECT_KINDS } from "./primitives.js";
import { Journal } from "./journal.js";
import type {
  AgentHandleValue,
  AskRequest,
  ChannelHandleValue,
  CheckpointRequest,
  CheckpointRaw,
  ConclaveRequest,
  EffectContext,
  EffectHandler,
  MonitorRequest,
  NotifyRequest,
  ObserveRequest,
  ParticipantRequest,
  SleepRequest,
  SpawnRequest,
  TurnRequest,
  TurnResultValue,
  WaitRequest,
} from "./effects.js";

/** One effect, in the order the run reached it. */
export interface PlannedEffect {
  readonly step: string;
  readonly kind: string;
  readonly name: string;
  /** `ok`, `failed`, or `cancelled`. A cancelled branch is part of the plan and says so. */
  readonly status: string;
  /** Inside `once`: if the host dies during it, a person may be asked to settle it. */
  readonly atMostOnce?: true;
}

/** An agent the program would spawn, with the permits it would hold. */
export interface PlannedAgent {
  readonly persona: string;
  /** The agent program the spawn names. Without it the persona or the manager decides. */
  readonly agent?: string;
  readonly worktree?: string;
  readonly role?: string;
  readonly permits?: Readonly<Record<string, unknown>>;
  readonly joins: readonly string[];
}

/** A point where the run stops and waits for a person. */
export interface PlannedCheckpoint {
  readonly step: string;
  readonly name: string;
  readonly prompt: string;
  readonly timeout?: string;
  readonly onExpiry?: string;
  readonly to?: string;
}

/**
 * A point where the run blocks on something OUTSIDE the mesh.
 *
 * Reported beside the checkpoints rather than folded into the effect list, and for the same reason
 * checkpoints are: both are places a run STOPS, which is what someone reading a plan before
 * starting it actually wants to know. A checkpoint stops for a person; this stops for the world.
 */
export interface PlannedWait {
  readonly step: string;
  readonly name: string;
  readonly every: string;
  /** How long the wait has, as a duration, read off the plan rather than as an absolute instant. */
  readonly deadline: string;
}

export interface DryRunReport {
  readonly effects: readonly PlannedEffect[];
  readonly agents: readonly PlannedAgent[];
  readonly checkpoints: readonly PlannedCheckpoint[];
  /** Where the run would block on a non-mesh resource. See {@link PlannedWait}. */
  readonly waits: readonly PlannedWait[];
  /** Total virtual time the simulated run consumed, in ms. */
  readonly elapsedMs: number;
  readonly steps: number;
  /**
   * Script entries the run never reached, usually a renamed step. Surfaced in the report rather
   * than left for someone to ask about: a script that silently stops matching is a test that
   * silently stops testing.
   */
  readonly unusedScript: readonly string[];
  /** Each `log(...)` line the run wrote, in order, with the scope it was written from. */
  readonly log: readonly { readonly scope: string; readonly values: readonly unknown[] }[];
  readonly journal: Journal;
}

/** A dry run whose program failed under its script: what ran up to the fault, and the fault. The
 *  walk's step count is not reported, because the walk did not finish. */
export interface DryRunFailure extends Omit<DryRunReport, "steps"> {
  /** The program's own fault, an L3xxx effect call shape or L4xxx run time error, such as L4007 for a
   *  checkpoint scripted expired under the default onExpiry "fail". */
  readonly fault: Error & { readonly code: string };
}

/**
 * Wrap a handler so every request through it is recorded, and delegate everything unchanged.
 *
 * Deliberately NOT a `SimHandler` subclass. A dry run over the production handler is the thing
 * that makes the report worth trusting, and inheritance would tie it to simulation forever.
 *
 * It implements every member, the optional ones included, so a member added to the contract is a
 * type error here until it is forwarded rather than a hook the wrapper silently drops.
 */
export class RecordingHandler implements Required<EffectHandler> {
  readonly spawns: SpawnRequest[] = [];
  readonly checkpointsAsked: { req: CheckpointRequest; step: string }[] = [];
  readonly waits: { req: ObserveRequest; step: string }[] = [];

  constructor(private readonly inner: EffectHandler) {
    const check = simScopeFaults.get(inner);
    if (check) simScopeFaults.set(this, check);
  }

  now(): number {
    return this.inner.now();
  }

  async spawn(req: SpawnRequest, ctx: EffectContext): Promise<AgentHandleValue> {
    this.spawns.push(req);
    return await this.inner.spawn(req, ctx);
  }

  async participant(req: ParticipantRequest, ctx: EffectContext): Promise<AgentHandleValue> {
    return await this.inner.participant(req, ctx);
  }

  async checkpoint(req: CheckpointRequest, ctx: EffectContext): Promise<CheckpointRaw> {
    this.checkpointsAsked.push({ req, step: stepKeyString(ctx.key) });
    return await this.inner.checkpoint(req, ctx);
  }

  async turn(req: TurnRequest, ctx: EffectContext): Promise<TurnResultValue> {
    return await this.inner.turn(req, ctx);
  }
  async ask(req: AskRequest, ctx: EffectContext): Promise<unknown> {
    return await this.inner.ask(req, ctx);
  }
  async sleep(req: SleepRequest, ctx: EffectContext): Promise<null> {
    return await this.inner.sleep(req, ctx);
  }
  async wait(req: WaitRequest, ctx: EffectContext): Promise<unknown | null> {
    return await this.inner.wait(req, ctx);
  }
  /**
   * A `waitUntil`'s cadence, recorded so the PLAN says what this run would block on.
   *
   * Only the FIRST observation of a step is reported. A dry run's audience is someone asking "what
   * will this program do", and a wait that polls hourly for a day is one decision, not 24; listing
   * every cadence tick would bury the plan in the least informative rows it has. The count is the
   * interesting part and it belongs to the run, not the plan.
   */
  async observe(req: ObserveRequest, ctx: EffectContext): Promise<boolean> {
    if (req.attempt === 0) this.waits.push({ req, step: stepKeyString(ctx.key) });
    return await this.inner.observe(req, ctx);
  }
  async notify(req: NotifyRequest, ctx: EffectContext): Promise<null> {
    return await this.inner.notify(req, ctx);
  }
  async monitor(req: MonitorRequest, ctx: EffectContext): Promise<null> {
    return await this.inner.monitor(req, ctx);
  }
  async openConclave(req: ConclaveRequest, ctx: EffectContext): Promise<ChannelHandleValue> {
    return await this.inner.openConclave(req, ctx);
  }
  async closeConclave(req: ConclaveRequest, ctx: EffectContext): Promise<null> {
    return await this.inner.closeConclave(req, ctx);
  }
  /**
   * Forwarded, so a simulator wrapped here keeps its pacing behind the worker bridge (#2240). A
   * wrapped handler without the hook has nothing to pace and nothing to release.
   */
  useQuiescence(settled: () => Promise<void>): () => void {
    return this.inner.useQuiescence?.(settled) ?? (() => {});
  }
}

export interface DryRunOptions {
  readonly runId?: string;
  readonly seed?: string;
  readonly file?: string;
  readonly stepBudget?: number;
  readonly yieldEvery?: number;
  /** The journal the run records into, for its `runId`. A dry run that does not complete returns no
   *  report, so this is where a caller reads the step it stopped at. */
  readonly journal?: Journal;
}

/**
 * Simulate `source` under `script` and report what it would do.
 *
 * The simulator refuses any unscripted effect (L6001), so a dry run of a program whose script does
 * not cover it FAILS rather than reporting a shorter plan. That is the intended behaviour and it is
 * the whole reason to trust the output: a report that stopped early and said so is useful, and one
 * that quietly described half a program would be worse than no report.
 */
export async function dryRun(
  source: string,
  script: SimScript = {},
  options: DryRunOptions = {},
): Promise<DryRunReport> {
  const outcome = await dryRunOutcome(source, script, options);
  if ("fault" in outcome) throw outcome.fault;
  return outcome;
}

/**
 * {@link dryRun}, except that a program which fails under its script is a completed simulation:
 * the report of what ran up to the fault is returned with the fault. An unscripted effect (L6xxx)
 * or any other stop still throws, because that run did not complete.
 */
export async function dryRunOutcome(
  source: string,
  script: SimScript = {},
  options: DryRunOptions = {},
): Promise<DryRunReport | DryRunFailure> {
  const sim = new SimHandler(script);
  const startedAt = sim.now();
  const recorder = new RecordingHandler(sim);
  const runId = options.runId ?? "dry-run";
  const journal = options.journal ?? new Journal({ run: runId });
  const log: { scope: string; values: readonly unknown[] }[] = [];

  let steps: number | undefined;
  let fault: DryRunFailure["fault"] | undefined;
  try {
    ({ steps } = await run(source, {
      runId,
      handler: recorder,
      journal,
      onLog: (line) => log.push({ scope: line.scope, values: [...line.values] }),
      ...(options.seed !== undefined ? { seed: options.seed } : {}),
      ...(options.file !== undefined ? { file: options.file } : {}),
      ...(options.stepBudget !== undefined ? { stepBudget: options.stepBudget } : {}),
      ...(options.yieldEvery !== undefined ? { yieldEvery: options.yieldEvery } : {}),
    }));
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (!(e instanceof Error) || typeof code !== "string" || !/^L[34][0-9]{3}$/.test(code)) throw e;
    fault = e as DryRunFailure["fault"];
  }

  const effects: PlannedEffect[] = journal.entries().map((e) => ({
    step: `${e.scope}/${e.kind}${e.name === "" ? "" : `:${e.name}`}#${e.occurrence}`,
    kind: e.kind,
    name: e.name,
    status: e.status ?? e.state,
    ...((EFFECT_KINDS as readonly string[]).includes(e.kind) && e.scope.includes("/once:") ? { atMostOnce: true as const } : {}),
  }));

  const agents: PlannedAgent[] = recorder.spawns.map((s) => ({
    persona: s.persona,
    ...(s.agent !== undefined ? { agent: s.agent } : {}),
    ...(s.worktree !== undefined ? { worktree: s.worktree } : {}),
    ...(s.role !== undefined ? { role: s.role } : {}),
    ...(s.permits !== undefined ? { permits: s.permits } : {}),
    joins: (s.join ?? []).map((c) => c.channel),
  }));

  const checkpoints: PlannedCheckpoint[] = recorder.checkpointsAsked.map(({ req, step }) => {
    const name = step.slice(step.lastIndexOf(":") + 1, step.lastIndexOf("#"));
    return {
      step,
      name,
      prompt: req.prompt,
      ...(req.timeout !== undefined ? { timeout: req.timeout } : {}),
      ...(req.onExpiry !== undefined ? { onExpiry: req.onExpiry } : {}),
      ...(req.to !== undefined ? { to: req.to } : {}),
    };
  });

  const waits: PlannedWait[] = recorder.waits.map(({ req, step }) => ({
    step,
    name: req.name,
    every: req.every,
    deadline: req.deadline,
  }));

  const report = { effects, agents, checkpoints, waits, elapsedMs: sim.now() - startedAt, unusedScript: sim.unusedScript(), log, journal };
  return fault !== undefined ? { ...report, fault } : { ...report, steps: steps! };
}

/** Render a report for a human. The order is the order the run would take. */
export function renderReport(report: DryRunReport): string {
  const out: string[] = [];
  const dur = (ms: number): string => {
    if (ms < 1_000) return `${ms}ms`;
    if (ms < 60_000) return `${Math.round(ms / 1_000)}s`;
    if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
    return `${(ms / 3_600_000).toFixed(1)}h`;
  };

  out.push(`Dry run: ${report.effects.length} effects, ${report.agents.length} agents, ${dur(report.elapsedMs)} of simulated time.`);

  if (report.checkpoints.length > 0) {
    // First, and named as a person's problem rather than a step type. This is the part of the
    // report someone acts on before starting the run.
    out.push("", `A person is asked ${report.checkpoints.length} time(s):`);
    for (const c of report.checkpoints) {
      const on = c.onExpiry === undefined ? "" : `, then ${c.onExpiry}`;
      const t = c.timeout === undefined ? "waits indefinitely" : `waits ${c.timeout}${on}`;
      out.push(`  ${c.name}   "${c.prompt}"   (${t})`);
    }
  } else {
    out.push("", "No checkpoints: this run never stops for a person.");
  }

  if (report.waits.length > 0) {
    // Beside the checkpoints and for the same reason: this is where the run STOPS, and someone
    // reading a plan before starting it is deciding whether these waits are the ones they meant.
    out.push("", `The run blocks on something outside the mesh ${report.waits.length} time(s):`);
    for (const w of report.waits) {
      out.push(`  ${w.name}   observes every ${w.every}, gives up after ${w.deadline}`);
    }
  }

  if (report.agents.length > 0) {
    out.push("", "Agents:");
    for (const a of report.agents) {
      const bits = [
        a.agent === undefined ? null : `agent ${a.agent}`,
        a.worktree === undefined ? null : `worktree ${a.worktree}`,
        a.role === undefined ? null : `role ${a.role}`,
        a.permits === undefined ? null : `permits ${JSON.stringify(a.permits)}`,
        a.joins.length === 0 ? null : `joins ${a.joins.join(", ")}`,
      ].filter((x) => x !== null);
      out.push(`  ${a.persona}${bits.length === 0 ? "" : `   ${bits.join("   ")}`}`);
    }
  }

  out.push("", "Effects, in order:");
  for (const e of report.effects) {
    const held = e.atMostOnce === true ? "   at most once" : "";
    out.push(`  ${e.status === "ok" ? " " : "!"} ${e.step}${e.status === "ok" ? "" : `   ${e.status}`}${held}`);
  }

  if (report.unusedScript.length > 0) {
    out.push("", `Script entries never reached: ${report.unusedScript.join(", ")}`);
  }
  return out.join("\n");
}
