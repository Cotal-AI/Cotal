import type { CotalMeta } from "./agui.js";
import { usageModel } from "./usage-model.js";

/** One model call of a run, already in the units of `CotalMeta.usage`: `input` counts every prompt
 *  token, cached or not, and `output` every generated token, reasoning included. A field the harness
 *  did not report for the call is left out. */
export interface RunStepUsage {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
  reasoning?: number;
  costUsd?: number;
  model?: string;
}

/** What the harness says about one step now. While `final` is false the step has begun and its
 *  numbers are not all in, or it is not the whole of what it stands for, so the run cannot be summed. */
export interface StepReading {
  usage?: RunStepUsage;
  final: boolean;
  /** The step ended in a way that hands the turn to a next step, such as a tool call: a run whose
   *  last step is one has not shown that it is complete, because the next step shows no sign of
   *  itself until it writes its first record. */
  continues?: boolean;
  /** The reading only gates the run: it stands for no model call, so it needs no usage. */
  guard?: boolean;
}

const FIELDS = [
  ["input", "inputTokens"],
  ["cacheRead", "cacheReadTokens"],
  ["cacheWrite", "cacheWriteTokens"],
  ["output", "outputTokens"],
  ["reasoning", "reasoningTokens"],
  ["costUsd", "costUsd"],
] as const;

const reported = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

/**
 * The run's `cotal` metadata for its closing event: each count summed over the steps, and the model
 * of the last step that named one, which is left out when the rule does not emit it. A count is published only when every step reported it, because a
 * sum over some of the steps is a wrong number. A run whose steps reported nothing has no block, so a
 * reader can tell "none" from "unknown". A cache or reasoning total larger than the total it is a
 * part of contradicts the stated rule, so it is dropped rather than published.
 */
export function runUsageMeta(steps: Iterable<RunStepUsage>): Pick<CotalMeta, "usage"> | undefined {
  const sum: Partial<Record<keyof RunStepUsage, number>> = {};
  const seen: Partial<Record<keyof RunStepUsage, number>> = {};
  let count = 0;
  let model: string | undefined;
  for (const step of steps) {
    count += 1;
    for (const [key] of FIELDS) {
      const value = step[key];
      if (!reported(value)) continue;
      sum[key] = (sum[key] ?? 0) + value;
      seen[key] = (seen[key] ?? 0) + 1;
    }
    if (step.model !== undefined) model = usageModel(step.model);
  }
  for (const [key] of FIELDS) if (seen[key] !== count) delete sum[key];
  if ((sum.cacheRead ?? 0) + (sum.cacheWrite ?? 0) > (sum.input ?? Infinity)) {
    delete sum.cacheRead;
    delete sum.cacheWrite;
  }
  if ((sum.reasoning ?? 0) > (sum.output ?? Infinity)) delete sum.reasoning;
  const usage: NonNullable<CotalMeta["usage"]> = {};
  for (const [key, wire] of FIELDS) if (sum[key] !== undefined) usage[wire] = sum[key];
  if (Object.keys(usage).length === 0) return undefined;
  if (model !== undefined) usage.model = model;
  return { usage };
}

/**
 * The model steps of the runs a connector has open, in the order the harness ran them.
 *
 * A mapper {@link begin}s a step at the first sign that it has begun, before its numbers exist, and
 * {@link attach}es its reading when they arrive. The harness may keep updating a step after its last
 * record, so every later read of the session {@link refresh}es the readings held. A step read again
 * replaces its earlier reading instead of adding to it. A run reports only when every step that has
 * begun is final and has figures, because a sum over some of the steps is a wrong number that looks
 * complete: a run closed in the middle of a step reports no block, whatever way it closed.
 */
export class RunUsageLedger {
  private readonly steps = new Map<string, StepReading>();
  private readonly runs = new Map<string, Set<string>>();

  /** `resumedRun` is the run already open when the mapper was built: steps this ledger never saw
   *  belong to it, so it reports none. */
  constructor(private readonly resumedRun?: string) {}

  /** The step has begun in the run and has no reading yet. A step already held keeps its reading. */
  begin(runId: string, key: string): void {
    let keys = this.runs.get(runId);
    if (keys === undefined) this.runs.set(runId, (keys = new Set()));
    keys.add(key);
    if (!this.steps.has(key)) this.steps.set(key, { final: false });
  }

  /** The step belongs to the run, and `reading` is the latest the harness gave for it. A step the
   *  ledger holds already is replaced only by a reading the mapper has just read, so a connector
   *  that reads one step several times ends on its last reading. */
  attach(runId: string, key: string, reading: StepReading): void {
    let keys = this.runs.get(runId);
    if (keys === undefined) this.runs.set(runId, (keys = new Set()));
    keys.add(key);
    this.steps.set(key, reading);
  }

  /** A later reading of a step: it replaces the one held, and a step no run holds is left out. */
  refresh(key: string, reading: StepReading): void {
    if (this.steps.has(key)) this.steps.set(key, reading);
  }

  meta(runId: string): Pick<CotalMeta, "usage"> | undefined {
    if (runId === this.resumedRun) return undefined;
    const usages: RunStepUsage[] = [];
    let last: StepReading | undefined;
    for (const key of this.runs.get(runId) ?? []) {
      const reading = this.steps.get(key);
      if (reading === undefined || !reading.final) return undefined;
      if (reading.guard) continue;
      if (reading.usage === undefined) return undefined;
      usages.push(reading.usage);
      last = reading;
    }
    return last?.continues ? undefined : runUsageMeta(usages);
  }

  /** The `cotal` field for the event that closes `runId`, spread into its constructor: the run's
   *  block, or nothing. The run is forgotten with it. */
  close(runId: string): { cotal: CotalMeta } | Record<string, never> {
    const cotal = this.meta(runId);
    this.forget(runId);
    return cotal ? { cotal } : {};
  }

  forget(runId: string): void {
    for (const key of this.runs.get(runId) ?? []) this.steps.delete(key);
    this.runs.delete(runId);
  }
}
