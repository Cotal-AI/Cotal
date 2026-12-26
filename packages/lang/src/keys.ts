/**
 * Step keys: `(scope path, effect kind, step name, occurrence)`, with the input hash compared
 * after lookup rather than folded into the key.
 *
 * Never execution position. Positional keying is the durable-execution field's documented worst
 * production pain, and an LLM author restructures control flow freely, so positions are the one
 * thing that will not survive an edit.
 *
 * The scope path exists for one reason: inside a concurrency combinator, branches interleave, so
 * a per-run occurrence counter would race. Two branches both calling `turn(x, { name: "review" })`
 * would fight over occurrence 0 and the winner would depend on wall-clock timing, which is
 * exactly the nondeterminism replay cannot tolerate. Each branch therefore gets its own counter
 * namespace, and a combinator's own occurrence is allocated synchronously at the call, which sits
 * in already-deterministic code.
 */

import { createHash } from "node:crypto";
import { canonicalize } from "json-canonicalize";
import type { EffectKind } from "./primitives.js";
import { RuntimeFault } from "./errors.js";

/** The concurrency combinators that open a scope. */
export type ScopeKind = "parallel" | "race" | "fanOut" | "conclave" | "once";

/**
 * The spec's §7 scope traits that readers branch on, one row per kind. Keyed by `ScopeKind`, so a
 * kind added to the union does not compile until it has a row: a list per trait let a new kind
 * compile with a list missed and fail at run time, on some paths only.
 *
 * `assembles`: the settled value is an assembly of branch outcomes, where a branch position may be
 * absent. `conclave` and `once` settle their one body's own value.
 *
 * `reenters`: a fork whose cut lies inside the scope enters it again rather than refusing (L5020),
 * which is sound only for a scope that decides nothing of its own.
 *
 * `dispatches`: the scope calls the handler itself, as `conclave` does to open its channel. It owes
 * what an effect owes (a durable request id, the host's stop, the effect ceiling, a cancel re-check
 * after its begin, the L4028 refusal inside `once`), and a migration cannot walk into it, because
 * the handler's answer was never journalled.
 *
 * Each row is frozen because `scopeTraits` hands out the shared row, and a write to it would change
 * the journal's crossing rule and the fork refusal for the whole process.
 */
const SCOPE_TRAITS: Readonly<Record<ScopeKind, { readonly assembles: boolean; readonly reenters: boolean; readonly dispatches: boolean }>> = {
  parallel: Object.freeze({ assembles: true, reenters: true, dispatches: false }),
  race: Object.freeze({ assembles: true, reenters: false, dispatches: false }),
  fanOut: Object.freeze({ assembles: true, reenters: true, dispatches: false }),
  conclave: Object.freeze({ assembles: false, reenters: false, dispatches: true }),
  once: Object.freeze({ assembles: false, reenters: true, dispatches: false }),
};

/** A journal kind's scope traits, or undefined when it is not a scope. It takes a string because a
 *  kind read back from a store is only that. */
export function scopeTraits(kind: string): (typeof SCOPE_TRAITS)[ScopeKind] | undefined {
  return Object.hasOwn(SCOPE_TRAITS, kind) ? SCOPE_TRAITS[kind as ScopeKind] : undefined;
}

/**
 * What may name a level of the scope PATH: a concurrency combinator, or a `waitUntil`.
 *
 * `waitUntil` is not a concurrency combinator and does not open a scope in the §7 sense: it writes
 * an ordinary effect entry and launches no branches. It appears here because it needs the one
 * thing a scope frame provides, A FRESH KEY NAMESPACE PER OBSERVATION, and the reason is the
 * defect this primitive exists to fix, one level down.
 *
 * A probe reaches the outside world the only way a program can: by performing an effect. Those
 * effects allocate keys in the frame the probe runs in. Give every observation the SAME namespace
 * and observation 2's probe allocates the key observation 1's probe already settled, so the
 * journal answers `replay` and hands back the first look's result — the wait re-observes, and its
 * probe does not. Measured before this existed: a resumed wait called its probe again and the
 * probe's own `ask` replayed a recorded "pending", so the fix would have been exactly as broken as
 * what it replaced, one layer deeper and much harder to see.
 *
 * So each observation runs in `/waitUntil:<name>#<n>/b:<observation>`, and a resumed wait's next
 * observation is a namespace nothing has written to: a miss, which runs live.
 */
export type PathKind = ScopeKind | "waitUntil";

/**
 * What a journal entry can be keyed as: an effect, or a concurrency SCOPE.
 *
 * The scope kinds are here because a combinator writes an entry for itself, and without them that
 * entry has no legal key and no legal kind — which is the state this package was in: scopes pushed
 * a frame, allocated an occurrence, and journalled nothing, so a replayed `race` re-raced and could
 * resolve a different arm with nothing recorded saying which one had won.
 */
export type JournalKind = EffectKind | ScopeKind;

export interface ScopeFrame {
  readonly kind: PathKind;
  /** The combinator's step name, or null when it was not named. */
  readonly name: string | null;
  /** Which entry into this combinator, within the enclosing namespace. */
  readonly occurrence: number;
  /** Array index, record field name, the fan-out item's key, or a `waitUntil`'s observation index. */
  readonly branch: string;
}

export interface StepKey {
  readonly scope: readonly ScopeFrame[];
  readonly kind: JournalKind;
  /** The literal step name, or "" when the effect was not named. */
  readonly name: string;
  readonly occurrence: number;
}

/** `sha256:<hex>` over the RFC 8785 canonical form, matching the digest discipline used for
 *  contract artifacts elsewhere in the repo. */
export const DIGEST_PREFIX = "sha256:" as const;

/**
 * The identity a handler submits under, written on the pending entry BEFORE the handler runs.
 *
 * Four components, each load-bearing rather than defensive. `runId`, because two runs reaching the
 * same step with the same inputs would otherwise derive the same id and collide at a caller-scoped
 * idempotency boundary. `attempt`, because escalation mints twice under one entry, so the second
 * mint needs a second identity that is still derivable before it happens. The step key and input
 * hash are what make it the identity of THIS step's THIS call.
 *
 * base64url, not the `sha256:<hex>` form this carried first: an endpoint id token is
 * `[A-Za-z0-9_-]{1,64}`, and that form is 71 characters with a colon in it, so it was never a
 * legal id. This is 43 characters in exactly that alphabet, with no `.` to confuse the
 * dot-separated subject a goal id rides.
 */
export function requestId(runId: string, key: StepKey, inputHash: string, attempt = 0): string {
  return createHash("sha256")
    .update(canonicalize([runId, stepKeyString(key), inputHash, attempt]), "utf8")
    .digest("base64url");
}

/**
 * The token a hold for an at-most-once step is minted under. Derived, not the recorded id, because
 * the step's first dispatch may already have armed and settled a pause under that id, and a hold
 * minted there would read that settle back as its own. A pure function of the recorded id, so a
 * resume finds the same hold with nothing recorded before the mint.
 */
export function holdRequestId(requestId: string): string {
  return createHash("sha256").update(canonicalize([requestId, "hold"]), "utf8").digest("base64url");
}

/** A step is at-most-once when any frame on its scope path is a `once`. */
export function atMostOnce(scope: readonly ScopeFrame[]): boolean {
  return scope.some((f) => f.kind === "once");
}

export function digest(value: unknown): string {
  return DIGEST_PREFIX + createHash("sha256").update(canonicalize(value), "utf8").digest("hex");
}

/**
 * A program's identity, as one function so there is only one answer.
 *
 * The interpreter pins a run to this and a migration records the source it moved TO, and those two
 * must be the same hash of the same thing — a second copy of `digest({ source })` in another package
 * is a different function's answer wearing this one's name the moment either side changes.
 */
export function programHashOf(source: string): string {
  return digest({ source });
}

/**
 * The characters the key grammar reserves as STRUCTURE.
 *
 * `frameString` and `stepKeyString` below build a key by concatenation and escape nothing, so any
 * of these appearing inside a name or a branch key forges a path segment: a single branch keyed
 * `a/parallel:inner#0/b:b` prints exactly what a genuinely nested `a` → `inner` → `b` prints. The
 * validator refuses them at the source rather than escaping them here, because escaping would
 * change every key already written to a journal.
 *
 * It lives beside the grammar that reserves them: a key format that gains a delimiter and leaves
 * this set behind gives a validator that guards the wrong characters and still passes its tests.
 */
export const KEY_RESERVED_RE = /[/#:]/;

/**
 * Refuse a name or branch key that would forge structure, at the point the key is MINTED.
 *
 * The validator closes the static case, and it is the better place to close it — an author gets the
 * refusal before the run starts. But it can only see a LITERAL. `fanOut(items, (i) => sleep("1m",
 * { name: i }))` names each step after its item, which is idiomatic and is how a fan-out gets
 * distinct keys at all, and those values are usually data from outside the program. **A forged key
 * built from data is strictly easier to reach than one written in the source, and it is exactly the
 * case static analysis cannot see.** So the guard exists in both places on purpose: this is not a
 * belt on the validator's braces, it covers inputs the validator provably cannot.
 */
function assertKeySafe(value: string, what: string): void {
  if (!KEY_RESERVED_RE.test(value)) return;
  throw new RuntimeFault(
    "L3025",
    `${what} is ${JSON.stringify(value)}, which contains a character the step-key grammar reserves (\`/\`, \`#\` or \`:\`). Keys are built by concatenation and nothing is escaped, so this value would forge a scope path that a genuinely nested scope also produces — and two locations sharing a key share a durable journal row, silently when their inputs match.`,
  );
}

function frameString(f: ScopeFrame): string {
  const named = f.name === null ? f.kind : `${f.kind}:${f.name}`;
  return `/${named}#${f.occurrence}/b:${f.branch}`;
}

/** The canonical string form, used in the journal, the trace, and error messages. */
export function scopePathString(scope: readonly ScopeFrame[]): string {
  return scope.map(frameString).join("");
}

export function stepKeyString(key: StepKey): string {
  const named = key.name === "" ? key.kind : `${key.kind}:${key.name}`;
  return `${scopePathString(key.scope)}/${named}#${key.occurrence}`;
}

export function stepKeyEquals(a: StepKey, b: StepKey): boolean {
  return stepKeyString(a) === stepKeyString(b);
}

/**
 * One counter namespace. A run has one at the root, and every branch of every concurrency scope
 * gets its own child.
 *
 * Both counters are allocated synchronously at the call site, before the first await. That is the
 * whole determinism argument: the allocating code is either sequential or is itself inside an
 * already-deterministic namespace, so no two allocations can race.
 */
export class KeyScope {
  private readonly effectCounts = new Map<string, number>();
  private readonly scopeCounts = new Map<string, number>();
  private live = false;
  private readonly liveListeners: (() => void)[] = [];

  constructor(readonly path: readonly ScopeFrame[] = [], private readonly parent?: KeyScope) {}

  /** A step in this namespace is performed instead of replayed. The namespaces above hear it too. */
  goLive(): void {
    if (this.live) return;
    this.live = true;
    for (const tell of this.liveListeners) tell();
    this.parent?.goLive();
  }

  /** Resolves at the first step that is performed here or below. Until then a branch only replays. */
  whenLive(): Promise<void> {
    return this.live ? Promise.resolve() : new Promise((tell) => { this.liveListeners.push(tell); });
  }

  /** Allocate the next occurrence for an effect in this namespace, and build its key. */
  nextEffect(kind: EffectKind, name = ""): StepKey {
    // The validator refuses a reserved character in a LITERAL name, but a name can be computed —
    // `fanOut(items, (lens) => sleep("1m", { name: lens }))` is idiomatic and its name is only
    // known here. A static check cannot see that value, so the refusal has to exist at the point
    // where it does. Without this, a fan-out over items containing a `/` forges scope structure
    // from data, which is the same collision the validator closes for the static case and is
    // strictly easier to hit, because the items usually come from outside the program.
    assertKeySafe(name, `the name of this \`${kind}\``);
    const tag = `${kind}:${name}`;
    const occurrence = this.effectCounts.get(tag) ?? 0;
    this.effectCounts.set(tag, occurrence + 1);
    return { scope: this.path, kind, name, occurrence };
  }

  /**
   * Allocate the next occurrence for a concurrency scope entered from this namespace. Call once
   * per combinator call, then {@link branch} once per branch.
   */
  nextScope(kind: ScopeKind, name: string | null = null): number {
    // The THIRD place the same value can be computed, and the one that forges the most. `parallel`
    // and `race` do not require a literal name, so `parallel(b, { name: user.id })` puts outside
    // data straight into a scope frame; a value carrying `/` and `#` produced a path a genuinely
    // nested scope also produces, and the branches under it inherited the forgery.
    if (name !== null) assertKeySafe(name, `the name of this \`${kind}\``);
    const tag = `${kind}:${name ?? ""}`;
    const occurrence = this.scopeCounts.get(tag) ?? 0;
    this.scopeCounts.set(tag, occurrence + 1);
    return occurrence;
  }

  /**
   * The scope's OWN key, in the namespace that opened it.
   *
   * Allocation-free on purpose: {@link KeyScope.nextScope} already allocated the occurrence, and
   * calling this must not consume a second one. The scope entry therefore sits beside the effects
   * of the namespace that opened it (`/race:first-answer#0`), while its branches live under it.
   */
  scopeKey(kind: ScopeKind, name: string | null, occurrence: number): StepKey {
    return { scope: this.path, kind, name: name ?? "", occurrence };
  }

  /** The child namespace for one branch of a scope opened from here. */
  branch(kind: PathKind, name: string | null, occurrence: number, branchKey: string): KeyScope {
    // The other half of the same hazard, and the one the review actually found. A `fanOut` keyed by
    // a function over its items produces branch keys from DATA, so this is reachable without anyone
    // writing a suspicious literal anywhere in the program.
    assertKeySafe(branchKey, `the branch key of this \`${kind}\``);
    return new KeyScope([...this.path, { kind, name, occurrence, branch: branchKey }], this);
  }
}

/**
 * The branch keys for a combinator's argument. The record form is the default because its keys
 * survive both reordering and insertion; the array form is keyed by index, which shifts when a
 * branch is inserted, and the validator lints it.
 */
export function branchKeys(branches: readonly unknown[] | Readonly<Record<string, unknown>>): string[] {
  return Array.isArray(branches)
    ? branches.map((_, i) => String(i))
    : Object.keys(branches as Record<string, unknown>);
}
