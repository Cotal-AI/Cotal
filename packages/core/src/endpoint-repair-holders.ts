/**
 * The holder-only repair of a superseded credential family (SPEC 13.1), selected by `cursorMode: "holders"`.
 *
 * Its cursor carries only `v`, `opId`, `freezeToken`, `holders` and `verified`, so a build that knows no
 * broker step for this family parses it and resumes it by holder eviction. Because that cursor records no
 * mode, no verdict carries across attempts: every attempt clears `verified` and saves that before any
 * eviction, runs the broker step again, and evicts every holder in the mode the step answered.
 */
import type { EndpointRepairCursor } from "./lifecycle-state.js";
import { EVICT_PRINCIPALS_MAX } from "./evict.js";

/** What a broker step reports: applied (a normal return, `void` included) or skipped, with the reason. */
export type BrokerStepOutcome = { applied: true } | { skipped: string };

/** What a broker step returns. `void` is read as applied. */
export type BrokerStepAnswer = void | BrokerStepOutcome;

/** A broker key to revoke, with its cutoff. */
export type BrokerRevocationKey = { key: string; at: number; raise?: true };

/** A composition's own plan for its family, used in place of the ledger-derived plan. */
export interface HolderRepairPlan {
  /** The keys revoked at the broker; each holder in `holderOf` is evicted by these keys. */
  keys: BrokerRevocationKey[];
  holderOf: ReadonlyMap<string, string>;
  /** Holders with rows whose key is unknown or not revoked at the broker: swept with no key filter. */
  evictByHolder: readonly string[];
  /** Keyed rows issued after their key's cutoff: the push does not refuse them, so their holders are also swept with no key filter. */
  uncovered: readonly { holder: string; credentialId: string; iat: number }[];
}

/** A refusal of the holder-only repair, naming whether the broker step or an eviction failed. */
export class HolderRepairRefused extends Error {
  constructor(readonly stage: "broker" | "eviction", message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "HolderRepairRefused";
  }
}

/** The step's answer as an outcome. `void` is applied, as a normal return always was. */
export function brokerStepOutcome(answer: unknown): BrokerStepOutcome {
  if (answer === undefined) return { applied: true };
  const a = answer as { applied?: unknown; skipped?: unknown } | null;
  if (a && a.applied === true && a.skipped === undefined) return { applied: true };
  if (a && a.applied === undefined && typeof a.skipped === "string" && a.skipped.length > 0) return { skipped: a.skipped };
  throw new Error("the broker step answered neither applied nor skipped with a reason");
}

/** A step outcome a keyed cursor can record: only applied. A skip needs the holder-only cursor. */
export function requireApplied(answer: unknown): void {
  const outcome = brokerStepOutcome(answer);
  if ("skipped" in outcome)
    throw new Error(`the broker step skipped (${outcome.skipped}), and this repair keeps a keyed cursor, which cannot record a skip; only the holder-only repair accepts one`);
}

/** The plan a holder-only repair applies, read before any write; `undefined` with no broker step. A composed plan
 *  needs the holder-only cursor and a step, and a holder-only repair with a step needs a composed plan. */
export async function holderRepairPlanOf<R>(
  opts: { cursorMode?: "holders"; brokerPlan?: (family: readonly R[]) => Promise<HolderRepairPlan>; revokeAtBroker?: unknown },
  family: readonly R[],
): Promise<HolderRepairPlan | undefined> {
  if (opts.brokerPlan && (opts.cursorMode !== "holders" || !opts.revokeAtBroker))
    throw new Error("a composed broker plan requires the holder-only repair cursor and a broker step");
  if (opts.cursorMode === "holders" && opts.revokeAtBroker && !opts.brokerPlan)
    throw new Error("a holder-only repair with a broker step requires a composed broker plan");
  return opts.brokerPlan ? opts.brokerPlan(family) : undefined;
}

export interface HolderRepairInput {
  opId: string;
  freezeToken: number;
  /** Sorted unique holders this freeze must verify-evict. */
  holders: readonly string[];
  /** The durable cursor, when one is kept. */
  cursor?: {
    load: () => Promise<{ cursor: EndpointRepairCursor; revision: number } | null>;
    save: (cursor: EndpointRepairCursor, expectedRevision: number | null) => Promise<number>;
  };
  evict: (holderPrincipals: readonly string[], userKeys?: readonly string[]) => Promise<boolean[]> | boolean[];
  /** The broker step and its plan, both present or both absent. */
  step?: { plan: HolderRepairPlan; revokeAtBroker: (keys: readonly BrokerRevocationKey[]) => Promise<BrokerStepAnswer> };
  log: (line: string) => void;
}

export interface HolderRepairResult {
  cursor: EndpointRepairCursor;
  revision: number | null;
  outcome: BrokerStepOutcome | "no-step";
  /** Holders verified gone in this attempt, in the order they were recorded. */
  evicted: string[];
}

/** One attempt of the holder-only repair. Throws {@link HolderRepairRefused} when the step or an eviction fails. */
export async function repairByHolders(input: HolderRepairInput): Promise<HolderRepairResult> {
  const progress = await clearedCursor(input);
  const outcome = input.step ? await runStep(input.step, input.log) : "no-step";
  if (outcome === "no-step" || "skipped" in outcome) {
    await sweepUnfiltered(input, progress, input.holders);
  } else {
    await evictApplied(input, progress, input.step!.plan);
  }
  const remaining = input.holders.filter((h) => !progress.cursor.verified.includes(h));
  if (remaining.length > 0)
    throw new HolderRepairRefused("eviction", `${remaining.length} holder(s) were not verified gone: ${remaining.map((h) => `"${h}"`).join(", ")}`);
  return { cursor: progress.cursor, revision: progress.revision, outcome, evicted: progress.evicted };
}

type Progress = { cursor: EndpointRepairCursor; revision: number | null; evicted: string[] };

/** The attempt's cursor with no verdicts, saved over whatever is stored before anything is evicted. */
async function clearedCursor(input: HolderRepairInput): Promise<Progress> {
  const cursor: EndpointRepairCursor = { v: 1, opId: input.opId, freezeToken: input.freezeToken, holders: [...input.holders], verified: [] };
  if (!input.cursor) return { cursor, revision: null, evicted: [] };
  const stored = await input.cursor.load();
  const revision = await input.cursor.save(cursor, stored?.revision ?? null);
  input.log(`repair cursor: holder-only, op=${input.opId} freezeToken=${input.freezeToken} holders=${input.holders.length}; verified cleared for this attempt`);
  return { cursor, revision, evicted: [] };
}

/** An empty plan has nothing to publish, so the hook is not called and the step counts as applied, as in the keyed repair. */
async function runStep(step: NonNullable<HolderRepairInput["step"]>, log: (line: string) => void): Promise<BrokerStepOutcome> {
  if (step.plan.keys.length === 0) return { applied: true };
  let outcome: BrokerStepOutcome;
  try {
    outcome = brokerStepOutcome(await step.revokeAtBroker(step.plan.keys));
  } catch (e) {
    throw new HolderRepairRefused("broker", (e as Error)?.message ?? String(e), { cause: e });
  }
  log("skipped" in outcome
    ? `  broker step skipped: ${outcome.skipped}; every holder is evicted with no key filter`
    : `  revoked at the broker: ${step.plan.keys.length} key(s), confirmed by the broker serving now`);
  return outcome;
}

async function record(input: HolderRepairInput, progress: Progress, holders: readonly string[]): Promise<void> {
  const fresh = holders.filter((h) => !progress.cursor.verified.includes(h));
  if (fresh.length === 0) return;
  progress.evicted.push(...fresh);
  progress.cursor = { ...progress.cursor, verified: [...progress.cursor.verified, ...fresh].sort() };
  if (input.cursor) progress.revision = await input.cursor.save(progress.cursor, progress.revision);
}

/** Sweeps of at most {@link EVICT_PRINCIPALS_MAX} holders with no key filter. `onGone` decides which gone holders are recorded. */
async function sweepUnfiltered(
  input: HolderRepairInput, progress: Progress, holders: readonly string[],
  onGone: (gone: string[]) => string[] = (gone) => gone,
): Promise<Set<string>> {
  const goneAll = new Set<string>();
  for (let i = 0; i < holders.length; i += EVICT_PRINCIPALS_MAX) {
    const sweep = holders.slice(i, i + EVICT_PRINCIPALS_MAX);
    const verdicts = await evictOrRefuse(input, sweep);
    const gone = sweep.filter((_, j) => verdicts[j] === true);
    for (const h of gone) goneAll.add(h);
    await record(input, progress, onGone(gone));
    const unverified = sweep.filter((_, j) => verdicts[j] !== true);
    if (unverified.length > 0)
      throw new HolderRepairRefused("eviction", `principal(s) ${unverified.map((h) => `"${h}"`).join(", ")} not verified evicted`);
  }
  return goneAll;
}

async function evictOrRefuse(input: HolderRepairInput, holders: readonly string[], userKeys?: readonly string[]): Promise<boolean[]> {
  let verdicts: boolean[];
  try {
    verdicts = await input.evict(holders, userKeys);
  } catch (e) {
    throw new HolderRepairRefused("eviction", `eviction of ${holders.length} holder(s) was interrupted: ${(e as Error)?.message ?? String(e)}`, { cause: e });
  }
  if (verdicts.length !== holders.length)
    throw new HolderRepairRefused("eviction", `the evictor answered ${verdicts.length} verdict(s) for ${holders.length} holder(s)`);
  return verdicts;
}

/** An applied step: by key for every planned key, then with no key filter for each holder in `evictByHolder` or with an
 *  `uncovered` row. A holder is recorded only once every obligation it has in this attempt is met. */
async function evictApplied(input: HolderRepairInput, progress: Progress, plan: HolderRepairPlan): Promise<void> {
  const keysOf = new Map<string, string[]>();
  for (const { key } of plan.keys) {
    const holder = plan.holderOf.get(key);
    if (holder === undefined) throw new HolderRepairRefused("eviction", `the broker plan names no holder for key ${key}`);
    keysOf.set(holder, [...(keysOf.get(holder) ?? []), key]);
  }
  const needsSweep = new Set([...plan.evictByHolder, ...plan.uncovered.map((u) => u.holder)]);
  const foreign = [...keysOf.keys(), ...needsSweep].filter((h) => !input.holders.includes(h));
  if (foreign.length > 0) throw new HolderRepairRefused("eviction", `the broker plan names holder(s) outside the family: ${foreign.map((h) => `"${h}"`).join(", ")}`);
  const keyDone = new Set<string>();
  const keysVerified = (h: string) => (keysOf.get(h) ?? []).every((k) => keyDone.has(k));
  const keys = plan.keys.map((k) => k.key);
  for (let i = 0; i < keys.length; i += EVICT_PRINCIPALS_MAX) {
    const batch = keys.slice(i, i + EVICT_PRINCIPALS_MAX);
    const holders = [...new Set(batch.map((k) => plan.holderOf.get(k)!))].sort();
    const verdicts = await evictOrRefuse(input, holders, batch);
    const gone = new Set(holders.filter((_, j) => verdicts[j] === true));
    for (const k of batch) if (gone.has(plan.holderOf.get(k)!)) keyDone.add(k);
    await record(input, progress, holders.filter((h) => gone.has(h) && !needsSweep.has(h) && keysVerified(h)));
    const unverified = holders.filter((_, j) => verdicts[j] !== true);
    if (unverified.length > 0)
      throw new HolderRepairRefused("eviction", `the superseded keys of ${unverified.map((h) => `"${h}"`).join(", ")} were not verified gone`);
  }
  const swept = input.holders.filter((h) => needsSweep.has(h));
  await sweepUnfiltered(input, progress, swept, (gone) => gone.filter(keysVerified));
  // A holder with no planned key and no sweep obligation has nothing left on this family (its rows expired).
  await record(input, progress, input.holders.filter((h) => !keysOf.has(h) && !needsSweep.has(h)));
}
