/**
 * The run's pins: the resolved values that select which effects a run performs.
 *
 * A run is not pinned by its source alone. The seed decides pure draws, the logical epoch decides
 * what `now()` returns before the first effect, and the three limits decide whether a loop
 * completes or raises. Two runs of one program under different pins are two different runs, so the
 * pins are resolved once at start, recorded, and read back on every resume.
 *
 * The RESOLVED value is what is pinned. Defaulting the seed from the run id is fine; defaulting it
 * again on the next host is not, because "the default" is a property of the interpreter and the
 * interpreter is the thing that may have changed.
 */

import { CATALOG } from "./errors.js";
import { EFFECT_KINDS, type EffectKind } from "./primitives.js";

/** Optional run-wide limits for individual journalled effect kinds. */
export type EffectCeilings = Readonly<Partial<Record<EffectKind, number>>>;

function ceilingPins(value: EffectCeilings | undefined): EffectCeilings | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    throw new TypeError("ceilings must be a record of effect kinds and nonnegative safe integers");
  const result: Partial<Record<EffectKind, number>> = {};
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (typeof key !== "string" || !(EFFECT_KINDS as readonly string[]).includes(key) ||
        !descriptor.enumerable || !("value" in descriptor) || !Number.isSafeInteger(descriptor.value) || descriptor.value < 0)
      throw new TypeError(`invalid effect ceiling ${String(key)}: expected a known effect kind and a nonnegative safe integer`);
  }
  for (const kind of EFFECT_KINDS) if (Object.hasOwn(value, kind)) result[kind] = value[kind]!;
  return Object.freeze(result);
}

/**
 * The language version is a property of the ENGINE that runs a program, not of this module.
 *
 * There are two engines. The tree-walker in `interpret.ts` IS language version 1 and stays so
 * forever: it is the replay engine for every run recorded under 1, and a v1 record has nowhere else
 * to go. The engine in `engine/` is version 2 - a different language, not a faster one (`log` is
 * data there and refuses code, and the step unit is a transformed-site hit rather than a walker
 * dispatch), which is exactly what a version bump is for.
 *
 * SO THE VERSION IS PASSED IN rather than read from here. Bumping a single shared constant was
 * MEASURED and is not available: the walker would stamp 2 and compare 1, and every walker
 * fresh-run-then-resume round trip fails - 7 of 18 suites red, the differential gate among them.
 * Leaving the constant at 1 while the engine speaks 2 fails the other way: 2 suites red on the
 * checked-in v1 records. Each engine stamping AND comparing its own version breaks neither.
 *
 * Deliberately NOT the package version. `@cotal-ai/lang` versions in lockstep with every other
 * package in the repo, so a release of an unrelated package would otherwise invalidate every open
 * run in the space — a loud failure with no cause behind it, which is worse than no check at all.
 *
 * It is pinned at all because source and seed are not sufficient across an upgrade: unchanged
 * source can take a different branch BEFORE the first effect, where there is no input hash to
 * compare against and nothing to diverge on.
 */
export const WALKER_LANGUAGE_VERSION = "1";

/** The engine's language. See {@link WALKER_LANGUAGE_VERSION} for why these are two constants. */
export const ENGINE_LANGUAGE_VERSION = "2";

/** The compiled engine with managed participation on hosted runs. */
export const MANAGED_PARTICIPATION_VERSION = "3";

export type CompiledLanguageVersion = typeof ENGINE_LANGUAGE_VERSION | typeof MANAGED_PARTICIPATION_VERSION;

export function isCompiledLanguageVersion(version: string): version is CompiledLanguageVersion {
  return version === ENGINE_LANGUAGE_VERSION || version === MANAGED_PARTICIPATION_VERSION;
}

/**
 * THE CURRENT LANGUAGE: what a FRESH run gets, and the only thing a caller choosing no engine can
 * mean. It is the dispatcher's constant - it decides which engine a run with no recorded version is
 * routed to - and it is deliberately defined AS the engine's version rather than repeating "2", so
 * the two can never drift into disagreeing about what "current" is.
 */
export const LANGUAGE_VERSION = ENGINE_LANGUAGE_VERSION;

export const PIN_DEFAULTS = Object.freeze({
  yieldEvery: 1_024,
  stepBudget: 1_000_000,
  effectCeiling: 10_000,
});

/** Every pin, resolved. This is what lands on the run record and what a resume reads back. */
export interface RunPins {
  readonly seed: string;
  /**
   * The run's logical epoch. `now()` derives from THIS, never from the resuming host's clock; the
   * host clock is used only to stamp effects performed live on this attempt.
   */
  readonly startedAt: number;
  readonly yieldEvery: number;
  /**
   * Interpreter dispatches allowed in ONE WALK — not in the run. Steps are not recorded, so a
   * resume has nothing to recover a count from, and a replay re-walks the program anyway. This is
   * deliberately unlike `effectCeiling`, which IS a run bound because the journal records every
   * dispatch: the two are listed together and a lane fixing both for symmetry would invent a
   * counter with no source of truth.
   */
  readonly stepBudget: number;
  readonly effectCeiling: number;
  /** Absent on legacy records. Unlisted kinds have only the total effect ceiling. */
  readonly ceilings?: EffectCeilings;
  readonly languageVersion: string;
}

/** The loose per-run options a caller may supply. On a resume every one of them must agree. */
export interface PinnableOptions {
  readonly runId: string;
  readonly seed?: string;
  readonly startedAt?: number;
  readonly yieldEvery?: number;
  readonly stepBudget?: number;
  readonly effectCeiling?: number;
  readonly ceilings?: EffectCeilings;
}

/** A pin the caller supplied disagrees with the one the run was started under (L5009 / L5008). */
export class PinMismatch extends Error {
  constructor(
    readonly code: "L5008" | "L5009",
    readonly pin: string,
    readonly recorded: string | number,
    readonly supplied: string | number,
    message: string,
  ) {
    super(`${code} ${CATALOG[code]}\n\n${message}`);
    this.name = "PinMismatch";
  }
}

/**
 * Resolve the pin set for a FRESH run. `now` is the host clock, read exactly once: the logical
 * epoch is a recorded fact from here on, so a second read could not be the same run's epoch.
 */
export function resolvePins(options: PinnableOptions, now: number, languageVersion: string): RunPins {
  const ceilings = ceilingPins(options.ceilings);
  return Object.freeze({
    ...(ceilings !== undefined ? { ceilings } : {}),
    seed: options.seed ?? options.runId,
    startedAt: options.startedAt ?? now,
    yieldEvery: options.yieldEvery ?? PIN_DEFAULTS.yieldEvery,
    stepBudget: options.stepBudget ?? PIN_DEFAULTS.stepBudget,
    effectCeiling: options.effectCeiling ?? PIN_DEFAULTS.effectCeiling,
    languageVersion,
  });
}

/**
 * Bind a RESUME to the recorded pins, refusing any caller value that disagrees.
 *
 * The direction matters and is the whole rule: an absent option takes the record, a present one
 * that AGREES is harmless, and a present one that differs is refused rather than honoured. Honouring
 * it would silently make this a different run against the same journal, which is the same failure
 * an edited sleep duration causes and gets the same fail-loud treatment.
 */
export function bindPins(recorded: RunPins, options: PinnableOptions, languageVersion: string): RunPins {
  if (recorded.languageVersion !== languageVersion) {
    throw new PinMismatch(
      "L5008",
      "languageVersion",
      recorded.languageVersion,
      languageVersion,
      `This run started under language version ${recorded.languageVersion} and this engine is version ${languageVersion}. Source and seed do not pin behaviour across a semantics change: unchanged source can take a different branch before the first effect, where there is no input hash to diverge on.\n\nOptions\n  resume on the recorded version\n  fork(run, <step>)   start a new run on this version, keeping the prefix`,
    );
  }
  const recordedCeilings = ceilingPins(recorded.ceilings);
  const suppliedCeilings = ceilingPins(options.ceilings);
  if (suppliedCeilings !== undefined && JSON.stringify(suppliedCeilings) !== JSON.stringify(recordedCeilings ?? {}))
    throw new PinMismatch("L5009", "ceilings", JSON.stringify(recordedCeilings ?? {}), JSON.stringify(suppliedCeilings),
      "This run's per-kind effect ceilings differ from the caller's override. Resume without the override, or start a new run with different ceilings.");
  const checks: readonly [keyof RunPins & string, string | number | undefined, string | number][] = [
    ["seed", options.seed, recorded.seed],
    ["startedAt", options.startedAt, recorded.startedAt],
    ["yieldEvery", options.yieldEvery, recorded.yieldEvery],
    ["stepBudget", options.stepBudget, recorded.stepBudget],
    ["effectCeiling", options.effectCeiling, recorded.effectCeiling],
  ];
  for (const [pin, supplied, value] of checks) {
    if (supplied !== undefined && supplied !== value) {
      throw new PinMismatch(
        "L5009",
        pin,
        value,
        supplied,
        `This run is pinned to ${pin} ${JSON.stringify(value)} and the caller supplied ${JSON.stringify(supplied)}. Pins select which effects run, so a different value is a different run against a journal that was not written for it.\n\nOptions\n  resume without the override\n  fork(run, <step>)   re-run from a step under the new ${pin}`,
      );
    }
  }
  return recordedCeilings === undefined ? recorded : Object.freeze({ ...recorded, ceilings: recordedCeilings });
}
