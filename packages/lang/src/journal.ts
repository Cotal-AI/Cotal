/**
 * The step journal.
 *
 * Resume is not a cursor and not a fast-forward: it is re-running the program from the top with
 * journalled effects returning recorded results, matched by key. That is precisely why
 * out-of-order concurrency replays correctly, and it is the same thing as an effect handler's
 * resume() implemented by re-running the deterministic prefix, which is why no continuation or VM
 * state is ever serialized.
 *
 * The input hash is deliberately NOT part of the lookup key. It is compared after the entry is
 * found, so a changed input is a diagnosable divergence naming the step, rather than a silent
 * miss that quietly re-runs the effect and lets two versions of the truth coexist.
 */

import { canonicalize } from "json-canonicalize";
import { NotCrossable, assertCrossable, assertScopeValueCrossable, deepFreeze } from "./values.js";
import { RuntimeFault } from "./errors.js";
import { type JournalKind, type StepKey, scopeTraits, stepKeyString } from "./keys.js";
import { EFFECT_KINDS, type EffectKind } from "./primitives.js";
import { EffectError } from "./effects.js";

export type EntryState = "pending" | "settled";
export type EntryStatus = "ok" | "failed" | "cancelled" | "refused";

export interface EntryError {
  readonly code: string;
  readonly kind: string;
  readonly message: string;
  /**
   * WHERE THE THROW CAME FROM, kept only when the thrown value actually carried one.
   *
   * A handler fault is the one failure class whose cause is outside both the program and the
   * language, so the message alone ("timeout") names the symptom and nothing else. The stack is
   * the only field that says which host code produced it, and reading a fault out of a durable
   * journal is usually the only look anyone gets. Absent whenever the thrown value had no string
   * `stack`: a primitive throw carries none, and inventing one would name a place that never ran.
   */
  readonly stack?: string;
  readonly detail?: Readonly<Record<string, unknown>>;
  /**
   * THE VALUE A PROGRAM THREW out of a scope, so a replay hands `catch` that value and not this
   * record. Wrapped because `throw undefined` is legal and has no canonical form of its own: `{}` is
   * that throw. Absent when the failure is not a value the program threw, or is one the record
   * cannot carry.
   */
  readonly thrown?: { readonly value?: unknown };
}

export interface JournalEntry {
  readonly v: 1;
  /** Append order. For reading and rendering ONLY; matching never uses it. */
  readonly seq: number;
  readonly run: string;
  readonly scope: string;
  readonly kind: JournalKind;
  readonly name: string;
  readonly occurrence: number;
  readonly inputHash: string;
  /**
   * The identity the handler submits under, written HERE at `begin` rather than reported back
   * after the fact. Recovery reissues under it; `external` is what the handler learned and may be
   * absent entirely if the crash came first.
   */
  readonly requestId?: string;
  /**
   * WHICH attempt {@link JournalEntry.requestId} names, counted from 0.
   *
   * The id alone is not enough to recover an escalation. An escalated checkpoint mints twice under
   * one entry, and a resumed run that knows only the open id cannot tell whether the hop has been
   * spent: it re-runs the live body, mints a second time under the id the far side already holds,
   * and collects that mint's cached expiry as if it were a fresh observation. The index is what
   * makes "complete the open attempt" expressible at all. Absent on an entry written before this
   * rule, which reads as attempt 0 and is correct for every non-escalating effect.
   */
  readonly attempt?: number;
  readonly state: EntryState;
  readonly status?: EntryStatus;
  readonly result?: unknown;
  readonly error?: EntryError;
  /** The external resource this effect bound, so a crash mid-effect is recoverable. */
  readonly external?: Readonly<Record<string, unknown>>;
  /**
   * The binding of the hold opened for an at-most-once step (spec/cotal-lang.md §7.8). Its own
   * field so the first attempt's `external` stays on the entry as the write's evidence. An entry
   * carrying it is a held step.
   */
  readonly hold?: Readonly<Record<string, unknown>>;
  /**
   * WHAT THIS STEP HAS OBSERVED SO FAR, and the distinction this field exists to make is the whole
   * of #1459.
   *
   * `result` is what a resume hands back INSTEAD of running the step again. An OBSERVATION is the
   * opposite promise: it is what the world looked like at a moment that has passed, recorded so
   * the history is auditable, and explicitly NOT an answer a later activation may reuse. A
   * `waitUntil` whose predicate did not hold records the observation here and leaves the entry
   * PENDING, so a resume re-enters the live path and OBSERVES AGAIN.
   *
   * Written the other way round — a non-terminal observation settled as the step's `result` — is
   * precisely the defect: measured on the shape this primitive replaces, a run that observed
   * "pending" once replayed "pending" forever, for a resource that had since completed, and the
   * handler was never called again because `lookup` answers `replay` from a settled entry without
   * dispatching. A wait that cannot re-observe is not a wait; it is a cached first glance.
   *
   * Only the TERMINAL observation becomes `result`, because only that one is an answer.
   */
  readonly observations?: readonly { readonly at: number; readonly value: unknown }[];
  /**
   * A cancelling scope's INTENT, durable with its outcome.
   *
   * A journal write cancels nothing by itself: marking a branch cancelled while its agent keeps
   * working is how two agents come to share a worktree, one of them invisibly. So the losers are
   * recorded WITH the result, and `issued` flips only once the world agrees they are quiescent —
   * which is a fact about the world, established by whoever is driving, not by this record.
   */
  readonly cancel?: { readonly losers: readonly string[]; readonly issued: boolean };
  /**
   * `branchDigest`: what the arms this scope did NOT walk looked like when it ran.
   *
   * A settled `race` is replayed from its own entry, and a migration walks the RECORDED WINNING
   * branch alone — so an edit inside a LOSING arm is invisible to every check the walk performs.
   * Measured, not assumed: editing the winner's arm is caught, editing the loser's arm produced a
   * plan byte-identical to the plan for source that was never edited, and the child ran silently.
   * This binds the losers' bodies into the entry so that edit diverges directly.
   *
   * Optional in the entry shape and optional here: it is written only where the branch bodies are
   * literals in the source the interpreter is holding. A `race` over a variable has no branch node
   * to digest, and inventing one is worse than carrying nothing — hence "compare it IF the entry
   * carries one" rather than "require it".
   */
  readonly branchDigest?: string;
  /**
   * `branches`: the arm names this scope was made of, on a scope that FAILED.
   *
   * A successful scope carries them inside `result`, and `settle` writes `result` only when the
   * status is `ok` — result and error are exclusive, which is right. The consequence was not: a
   * FAILED scope recorded no arm names anywhere, so a migration reconstructed an empty winner set,
   * entered no branch, and awaited `Promise.race([])`, which never settles. It hung on source
   * nobody had edited. The names are not an outcome; they are what the scope WAS, and a scope that
   * failed was still made of arms.
   *
   * Written only on the failed path, because the ok path already carries them and duplicating a
   * fact into two places is how the two come to disagree.
   */
  readonly branches?: readonly string[];
  /**
   * A `conclave`'s CLOSURE, stated rather than inferred from the entry's state.
   *
   * The state cannot answer it. A cancelled conclave is `settled`/`cancelled` while its membership
   * is deliberately still live, and a scope whose body failed AND whose close failed settled
   * `failed` too — indistinguishable from "body failed, close succeeded", which an orphan walk
   * reads as closed. So the disposition is its own fact: `true` only once the handler acknowledged
   * the close. An entry that never settled is open by definition and carries nothing.
   */
  readonly closed?: boolean;
  readonly startedAt: number;
  readonly endedAt?: number;
}

/** What the interpreter should do when it reaches an effect. */
export type LookupVerdict =
  /** Nothing recorded: perform the effect live. */
  | { readonly verdict: "miss" }
  /** Recorded and successful: return the result, perform nothing. */
  | { readonly verdict: "replay"; readonly entry: JournalEntry }
  /** Recorded as failed: throw the recorded error, perform nothing. */
  | { readonly verdict: "replay-failed"; readonly entry: JournalEntry }
  /** Recorded as cancelled: re-raise cancellation in this branch. */
  | { readonly verdict: "replay-cancelled"; readonly entry: JournalEntry }
  /** Recorded as refused: no host could perform it yet. Perform it live, as a fresh attempt. */
  | { readonly verdict: "refused"; readonly entry: JournalEntry }
  /** Started but never settled: re-bind to `entry.external` and await its terminal. */
  | { readonly verdict: "pending"; readonly entry: JournalEntry }
  /** Recorded with different inputs: abort, mutate nothing, and report the diff. */
  | {
      readonly verdict: "diverged";
      readonly entry: JournalEntry;
      readonly recordedHash: string;
      readonly programHash: string;
    };

/**
 * Where a journal entry goes to survive the process that wrote it.
 *
 * The interpreter owns WHAT is recorded and WHEN; a store owns only durability, and it is handed
 * whole entries rather than deltas so it never has to reconstruct one. `append` must resolve only
 * once the entry is somewhere a resume on another host will find it — the pending half is awaited
 * before the handler runs, so a store that resolves early hands back exactly the crash window the
 * two-phase write exists to close.
 *
 * A run with no store is in-memory, which is what the simulator, the dry run and every test want:
 * durability is a property of where a run is hosted, not of what a program means.
 */
export interface JournalStore {
  append(entry: JournalEntry): Promise<void>;
}

/**
 * A store's refusal that could NOT be determined to have failed.
 *
 * A store that knows the append never landed says so by throwing an ordinary error. One that cannot
 * tell — a publish that timed out, a connection that died mid-flight — sets this, because the two
 * are different facts and the run must not be told the safer one. Everything else about the failure
 * is identical: the run stops either way.
 */
export interface IndeterminateAppend {
  readonly indeterminate: true;
}

export interface JournalInit {
  readonly run: string;
  readonly entries?: readonly JournalEntry[];
  /** Refuse to append. A migration's dry replay must never mutate the run it is checking. */
  readonly readOnly?: boolean;
  /** Where appends go to survive this process. Omitted, the journal is in-memory only. */
  readonly store?: JournalStore;
  /**
   * The most bytes a settled `ok` result may canonicalize to, checked AHEAD of the append
   * (L5006, {@link EffectResultTooLarge}). Whoever constructs the journal knows the store's
   * limit and passes it here; omitted, no bound is enforced, which is a statement and not a
   * default.
   */
  readonly resultBytes?: number;
}

/**
 * A durable append the store REFUSED.
 *
 * This is not an effect failure, and conflating the two is not cosmetic. A handler that completed
 * plus a log that would not accept the completion, recorded as one fact, is an entry saying the
 * work FAILED: a later replay then reports failure for work the world actually did, which is the
 * journal lying about the one thing it exists to remember. The domains are separate: "the world
 * said no" is the run's result, "the log said no" is the run losing its ability to have one. A
 * driver reads the second as
 * "stop, and do not record anything else", never as an outcome.
 *
 * Nothing was written and nothing in memory moved, so a caller holding this error knows exactly as
 * much as it did before the call.
 */
export class JournalAppendRejected extends Error {
  readonly code: string = "L5010";

  /** True when the store could not tell whether the entry landed. See {@link IndeterminateAppend}. */
  readonly indeterminate: boolean;

  constructor(
    readonly stepKey: string,
    readonly state: EntryState,
    readonly reason: Error,
  ) {
    const indeterminate = (reason as Partial<IndeterminateAppend> | null | undefined)?.indeterminate === true;
    super(
      `L5010 Journal append rejected\n\n  step  ${stepKey}   ${state}\n\n${reason.message}\n\n${
        indeterminate
          ? "Whether the entry was recorded is UNKNOWN — the store could not tell — and the in-memory journal was left as it was."
          : "The entry was not recorded and the in-memory journal was left as it was."
      } This is a durability failure, not an effect failure: whatever the effect did, it stands, and this run can no longer say so.`,
    );
    this.indeterminate = indeterminate;
    this.name = "JournalAppendRejected";
  }
}

/** The host stopped at the settling boundary of a turn without writing an outcome. */
export class TurnSettlementReleased extends Error {
  readonly code = "L5026";

  constructor(readonly reason: string, readonly recover: boolean) {
    super(`L5026 ${reason}`);
    this.name = "TurnSettlementReleased";
  }
}

/**
 * An effect result the journal will not record, refused AHEAD of the settling append (L5006).
 *
 * The check runs before the append and before anything in memory moves: the world has the
 * effect, the journal still holds the pending entry that names it, and nothing was written. That
 * is the recovery shape of a store refusal, which is why this extends
 * {@link JournalAppendRejected} and travels its uncatchable path everywhere one is matched. The
 * bound is the journal's own, handed in at construction by whoever knows the store's limit; a
 * journal constructed without one enforces none, and says so here rather than defaulting.
 */
export class EffectResultTooLarge extends JournalAppendRejected {
  override readonly code: string = "L5006";

  constructor(
    stepKey: string,
    readonly bytes: number,
    readonly bound: number,
  ) {
    super(stepKey, "settled", new Error("the canonical result exceeds the journal's bound"));
    this.name = "EffectResultTooLarge";
    this.message = `L5006 Effect result too large\n\n  step  ${stepKey}   ${bytes} bytes, bound ${bound}\n\nThe effect ran and its outcome stands in the world; the journal will not take a result this large, so the run can no longer record it. Refused ahead of the append: nothing was written and the entry is still pending.\n\nFix: return a smaller value (an id, a summary, an artifact reference) and keep bulk data outside the journal.`;
  }
}

export class JournalReadOnlyError extends Error {
  constructor(key: StepKey) {
    super(`journal is read-only; ${stepKeyString(key)} would have been appended`);
    this.name = "JournalReadOnlyError";
  }
}

/**
 * The step-key string an entry was written under, rebuilt from the entry itself.
 *
 * A recorded entry keeps the scope path as a STRING and its own `(kind, name, occurrence)` beside
 * it, so the key it was filed under is recoverable — but only by re-applying the grammar that
 * `stepKeyString` owns. That grammar lives in exactly one place and this is how anything outside
 * the language addresses a recorded step: a caller that re-joined the parts by hand would be
 * maintaining a second copy of a rule, and the first edit to the naming would silently address a
 * different step rather than fail.
 */
export function journalEntryKeyString(entry: JournalEntry): string {
  const named = entry.name === "" ? entry.kind : `${entry.kind}:${entry.name}`;
  return `${entry.scope}/${named}#${entry.occurrence}`;
}

/**
 * L5024, raised at the door every loader comes through.
 *
 * A binding is the one recorded field that was written with no domain check on it, so a journal from
 * before this rule, or from a store that is not this repo's, can carry an `external` the language
 * cannot express. Refusing it here rather than where it is re-bound is the no-fallbacks reading: a
 * corrupt entry that stays silent until a resume walks into it fails somewhere that cannot say why.
 *
 * WHICH DOOR CAN ACTUALLY FIRE, measured rather than assumed, and the first answer written here was
 * WRONG. The durable store encodes with `JSON.stringify`, and ALMOST every value `JSON.parse` can
 * produce is one this rule admits, including `-0`, which survives `JSON.parse("-0")` even though
 * `JSON.stringify` never writes it. The exception is the one that decides this comment: `JSON.parse`
 * installs its keys as OWN properties, so `{"__proto__":1}` mints an own `__proto__` that a literal
 * cannot spell, `assertCrossable` refuses it by name, and `JSON.stringify` writes it straight back
 * out again. That value ROUND-TRIPS THIS STORE, so the driver's door is not insurance against a
 * future store: it can fire on a durable journal written today, and `library.ts` guards the same
 * hazard one file away for `json.parse`. The WORKER's door catches a different set on top of it:
 * `workerData` is a structured clone, which preserves `Date`, `NaN`, `-0`, an own `undefined` key
 * and a `Map`.
 */
type RecordedField = "external" | "hold" | "error.detail" | "error.thrown" | "result" | "observations";

/**
 * WHY EACH FIELD MATTERS, said in its own words. One sentence for all three would have to be vague
 * enough to fit the loosest, and the operator reading this is deciding whether to repair a store.
 */
const WHAT_THE_FIELD_IS: Record<RecordedField, string> = {
  external: "`external` is what a resume re-binds the handler's own record to",
  hold: "`hold` is what a resume re-binds an at-most-once step's hold to",
  "error.detail": "`error.detail` is how a failed step explains itself, and a resume hands it to the program that catches it",
  "error.thrown": "`error.thrown` is the value a program threw out of a scope, and a resume hands it back to the program that catches it",
  result: "`result` is what a resume hands back INSTEAD of running the step again",
  observations:
    "`observations` is the history of what a still-waiting step saw, and a resumed `waitUntil` hands the newest one to the program's own predicate",
};

function bindingWithoutCanonicalForm(entry: JournalEntry, field: RecordedField, cause: NotCrossable): RuntimeFault {
  const step = `${entry.scope}/${entry.name === "" ? entry.kind : `${entry.kind}:${entry.name}`}#${entry.occurrence}`;
  return new RuntimeFault(
    "L5024",
    `A recorded value has no canonical form\n\n  entry seq ${entry.seq}   ${entry.kind}   \`${field}\` UNREADABLE\n`
      + `        step      ${step}\n        cause     ${cause.message}\n\n`
      + `${WHAT_THE_FIELD_IS[field]}, so a value the language cannot express is one `
      + "this run would hand back to the program as if it had been recorded. The entry cannot be read, and reading it as "
      + `anything else would invent a fact.\n\nOptions\n  repair the entry at seq ${entry.seq} in the store, so its `
      + `\`${field}\` is a value an effect boundary can carry\n  fork(run, "${step}")   start again from before this step`,
  );
}

/** What the crossing rule calls the value it is refusing, so its path reads as the record's own. */
const LABEL_OF: Record<RecordedField, string> = {
  external: "the recorded binding",
  hold: "the recorded hold binding",
  "error.detail": "the recorded failure detail",
  "error.thrown": "the recorded thrown value",
  result: "the recorded result",
  observations: "the recorded observation",
};

export class Journal {
  readonly run: string;
  readonly readOnly: boolean;
  private readonly store?: JournalStore;
  private readonly byKey = new Map<string, JournalEntry>();
  private readonly order: string[] = [];
  /**
   * Append order, allocated where the entry is BUILT rather than read off `order.length`.
   *
   * `begin` awaits a durable append before the key joins `order`, so two concurrent branches — which
   * is the normal shape, not an edge case — both read the same length and both claimed the same
   * `seq`. Rendering then showed two "first" steps, and any tooling ordering by it saw a tie it had
   * no way to break. A counter is allocated synchronously, so the two branches cannot observe the
   * same value however their awaits interleave.
   */
  private nextSeq = 0;
  /** Every key the current replay has looked up. What is left over is an orphan. */
  private readonly consumed = new Set<string>();

  /** See {@link JournalInit.resultBytes}. Absent, no bound is enforced. */
  private readonly resultBytes?: number;

  constructor(init: JournalInit) {
    this.run = init.run;
    this.readOnly = init.readOnly === true;
    if (init.store !== undefined) this.store = init.store;
    if (init.resultBytes !== undefined) this.resultBytes = init.resultBytes;
    for (const e of init.entries ?? []) {
      // A journal is ONE run's. Seeding it with another run's entry would make this run resume
      // against a history it never had — the keys are structural, so a foreign entry with the same
      // scope and name matches, and its recorded result is returned as if this run had produced it.
      if (e.run !== this.run)
        throw new Error(`journal for run ${this.run} was seeded with an entry from run ${e.run}; a run resumes only from its own journal`);
      // WHAT THE VOCABULARY CANNOT READ, IT REFUSES. A settled entry whose state or status is
      // outside the vocabulary would fall through every lookup verdict into "replay" and hand the
      // program its `result` field as recorded truth: measured, a corrupted status completed a
      // resume silently, nothing raised. Refusing at the seed names the entry while the
      // corruption is still a loadable fact rather than a wrong answer.
      if (e.state !== "pending" && e.state !== "settled")
        throw new Error(
          `journal for run ${this.run} was seeded with an entry whose state ${JSON.stringify((e as { state?: unknown }).state)} is not in the vocabulary (${journalEntryKeyString(e)}); a journal this package cannot read is refused, never replayed as data`,
        );
      if (e.state === "settled" && e.status !== "ok" && e.status !== "failed" && e.status !== "cancelled" && e.status !== "refused")
        throw new Error(
          `journal for run ${this.run} was seeded with a settled entry whose status ${JSON.stringify((e as { status?: unknown }).status)} is not in the vocabulary (${journalEntryKeyString(e)}); a journal this package cannot read is refused, never replayed as data`,
        );
      // The stored `scope` string is authoritative: it is what makes a journal readable back
      // without re-running the program that produced it.
      // THE BINDING IS THE FIELD WITH NO WRITE-SIDE HISTORY. `result` crossed `assertCrossable` when
      // it settled and the arguments crossed it when they dispatched; `external` reached the record
      // through {@link Journal.bind} with nothing between it and the store until the guards in
      // `enterStep` and `performScope`. The effect fence in `enterStep` covers both `performEffect`
      // and `performWaitUntil`. These two bind sites in perform.ts fence writes by ENUMERATION;
      // an already-written record is behind them either way. A loaded journal must pass this check.
      // THREE FIELDS, ONE RULE. `external` is what a resume re-binds to; `error.detail` is what a
      // failed step reports itself with. Both are values a handler chose: the bind-site guards check
      // `external`, and `recordableError` checks `error.detail` for effect and scope failure records.
      // `detail` is not hypothetical: a program that CATCHES an effect failure succeeds,
      // so a run can complete with an unreadable value sitting in a settled entry. Measured, and
      // through the worker that run dies on a structured-clone error naming a host algorithm.
      // `error.thrown` is the third, the program's own value, which a resume hands to its `catch`.
      // Its WRAPPER answers first: a replay reads `thrown.value`, so any shape but `{ value }`, or
      // `{}` for `throw undefined`, would replay as `throw undefined` or as a host error the program
      // catches, neither of which the run threw.
      const thrown: unknown = e.error?.thrown;
      if (thrown !== undefined && (thrown === null || Object.getPrototypeOf(thrown) !== Object.prototype || Object.keys(thrown).some((k) => k !== "value")))
        throw bindingWithoutCanonicalForm(
          e,
          "error.thrown",
          new NotCrossable("opaque", "`error.thrown` is not `{ value }`, or `{}` for `throw undefined`, so the value the program threw cannot be read from it"),
        );
      for (const [field, value] of [["external", e.external], ["error.detail", e.error?.detail], ["error.thrown", e.error?.thrown?.value]] as const) {
        if (value === undefined) continue;
        try {
          assertCrossable(value, LABEL_OF[field]);
        } catch (cause) {
          if (!(cause instanceof NotCrossable)) throw cause;
          throw bindingWithoutCanonicalForm(e, field, cause);
        }
      }
      // AND A HOLD'S BINDING, which a resume re-binds the hold to exactly as it re-binds `external`.
      if (e.hold !== undefined) {
        try {
          assertCrossable(e.hold, LABEL_OF.hold);
        } catch (cause) {
          if (!(cause instanceof NotCrossable)) throw cause;
          throw bindingWithoutCanonicalForm(e, "hold", cause);
        }
      }
      // AND THE OBSERVATIONS, by the same rule and for a reason the other two do not cover: an
      // observation is not merely READ back, it is handed to the program's own `terminal` predicate
      // on the next activation. A recorded observation the language cannot express would therefore
      // reach program code as an argument, which is further than a corrupt `result` ever travels.
      if (e.observations !== undefined) {
        try {
          assertCrossable(e.observations, LABEL_OF.observations);
        } catch (cause) {
          if (!(cause instanceof NotCrossable)) throw cause;
          throw bindingWithoutCanonicalForm(e, "observations", cause);
        }
      }
      // `result` IS THE THIRD FIELD, AND IT IS NOT READ LIKE THE OTHER TWO. An effect's result is
      // the handler's own value and answers to the rule whole. A SCOPE's result is the
      // interpreter's assembly `{ branches, value }`, and its branch positions may legitimately be
      // absent, so it answers to the same absence-exempt rule its write fence uses. `branches` is a
      // list of branch NAMES (strings) and needs no exemption.
      if (e.result !== undefined) {
        try {
          if (scopeTraits(e.kind) !== undefined) {
            const assembled = e.result as { readonly branches?: unknown; readonly value?: unknown };
            if (assembled.branches !== undefined) assertCrossable(assembled.branches, "the recorded branch list");
            assertScopeValueCrossable(assembled.value, "the recorded result.value", e.kind);
          } else {
            assertCrossable(e.result, LABEL_OF.result);
          }
        } catch (cause) {
          if (!(cause instanceof NotCrossable)) throw cause;
          throw bindingWithoutCanonicalForm(e, "result", cause);
        }
      }
      const full = `${e.scope}/${e.name === "" ? e.kind : `${e.kind}:${e.name}`}#${e.occurrence}`;
      // FROZEN ON THE WAY IN, because replay returns `entry.result` to the program as a value that
      // already crossed an effect boundary. The LIVE path freezes the result before it settles, but
      // a journal read back from a durable store is fresh deserialized data — measured before this
      // line: a program mutated a replayed spawn handle, and pushed into a replayed scope result,
      // with no L2031, on exactly the values whose recorded form is the one thing a resume trusts.
      // The journal never mutates an entry in place (every transition builds a new record), so
      // freezing the seed changes nothing else.
      this.byKey.set(full, deepFreeze(e));
      // FOLD THE LOG. A seed is an APPEND LOG, not a keyed view: the stream carries the pending
      // record and the settled one as two records (`journal-store.smoke`: "settling appends a second
      // record rather than editing the first"), `RunJournalAppender.steps()` replays both, and the
      // driver seeds a journal straight from that. `byKey` already folds — last write wins, which is
      // the settled row — so pushing the key again put the SAME entry in `order` twice and left the
      // journal's two views disagreeing: the ceiling counted one step and `entries()` reported two,
      // both resolving through `byKey`, so the pending row came back as a second copy of the settled
      // one. `orphans()` reads `order`, so an unconsumed step reached the migrate table twice — one
      // decision presented to an operator as two, about a step that happened once.
      //
      // FIRST occurrence, not last: `order` is the order the run PERFORMED its steps in, and a step
      // begins when its pending row is written. Re-pushing on settle would reorder history by
      // completion, which is a different sequence and not the one a reader is looking for.
      if (!this.order.includes(full)) this.order.push(full);
      if (e.seq >= this.nextSeq) this.nextSeq = e.seq + 1;
    }
  }

  private static keyOf(key: StepKey): string {
    return stepKeyString(key);
  }

  /**
   * Look the step up and say what the interpreter should do. Marks the key consumed, which is
   * what lets a migration tell "this step was removed" from "this step has not run yet".
   */
  lookup(key: StepKey, inputHash: string): LookupVerdict {
    const k = Journal.keyOf(key);
    this.consumed.add(k);
    const entry = this.byKey.get(k);
    if (entry === undefined) return { verdict: "miss" };
    if (entry.inputHash !== inputHash) {
      return {
        verdict: "diverged",
        entry,
        recordedHash: entry.inputHash,
        programHash: inputHash,
      };
    }
    if (entry.state === "pending") return { verdict: "pending", entry };
    if (entry.status === "failed") return { verdict: "replay-failed", entry };
    if (entry.status === "cancelled") return { verdict: "replay-cancelled", entry };
    if (entry.status === "refused") return { verdict: "refused", entry };
    return { verdict: "replay", entry };
  }

  /**
   * Durably record one entry, BEFORE the in-memory map is allowed to hold it.
   *
   * The order is the whole point. Mutating first leaves a volatile transition behind when the store
   * refuses: a `begin` whose append was rejected still reads as `pending`, and a `settle` whose
   * append was rejected still reads as settled, so the in-memory journal claims a durability the
   * store explicitly declined to provide. Persisting first means a rejected append changes nothing
   * at all, which is the only state a caller can reason about.
   *
   * With no store there is nothing to refuse: `persist` returns, the map is updated, and nothing is
   * awaited that could fail.
   */
  private async persist(k: string, entry: JournalEntry): Promise<JournalEntry> {
    if (this.store === undefined) return entry;
    try {
      await this.store.append(entry);
      return entry;
    } catch (e) {
      if (entry.kind === "turn" && entry.state === "settled" && e instanceof TurnSettlementReleased) throw e;
      // The hosted guard runs before any write. A final withdrawal refusal is an effect result,
      // so append that result and fold the same entry on both sides of the worker bridge.
      if (entry.kind === "turn" && entry.state === "settled" && entry.status === "cancelled"
        && e instanceof EffectError && e.kind === "turn-withdrawal") {
        const { code, kind, message, detail } = e;
        return this.persist(k, { ...entry, status: "failed", error: { code, kind, message, ...(detail === undefined ? {} : { detail }) } });
      }
      throw new JournalAppendRejected(k, entry.state, e as Error);
    }
  }

  /**
   * Append the `pending` half: the effect is about to be performed.
   *
   * AWAIT THIS BEFORE DISPATCHING. The entry carries the request id the handler will submit under,
   * and an identity that is not durable when the work is issued names nothing a resume can find.
   */
  async begin(key: StepKey, inputHash: string, startedAt: number, requestId?: string): Promise<JournalEntry> {
    if (this.readOnly) throw new JournalReadOnlyError(key);
    const k = Journal.keyOf(key);
    // A fresh attempt over a `refused` entry is the ONE re-begin there is: the step was never
    // attempted, so the new pending row supersedes the refusal, and readers folding by key see
    // the attempt. Anything else already begun is a caller bug, refused rather than rewritten.
    const existing = this.byKey.get(k);
    if (existing !== undefined && !(existing.state === "settled" && existing.status === "refused"))
      throw new Error(`begin over an existing entry for ${k}; only a refused step may begin again`);
    const entry: JournalEntry = {
      v: 1,
      seq: this.nextSeq++,
      run: this.run,
      scope: k.slice(0, k.lastIndexOf("/")),
      kind: key.kind,
      name: key.name,
      occurrence: key.occurrence,
      inputHash,
      ...(requestId !== undefined ? { requestId, attempt: 0 } : {}),
      state: "pending",
      startedAt,
    };
    await this.persist(k, entry);
    this.byKey.set(k, entry);
    // A re-begin keeps the step's first position: `order` is the order the run PERFORMED its
    // steps in, and the step began when its first pending row was written.
    if (existing === undefined) this.order.push(k);
    this.consumed.add(k);
    return entry;
  }

  /**
   * Point the pending entry at a NEW open identity, before the work under it is issued.
   *
   * Escalation mints twice under one entry, so between the hops the row must name the attempt that
   * is about to be open rather than the one that already settled. Without this a crash after the
   * second mint leaves the far side holding work under an identity the journal never recorded, and
   * recovery reissues the first attempt and gets its cached expiry.
   *
   * The INDEX moves with the id, and it is the half that recovery reads: an id says what to submit
   * under, the index says how much of the chain is already spent.
   */
  async reissueAs(key: StepKey, requestId: string, attempt: number): Promise<void> {
    if (this.readOnly) throw new JournalReadOnlyError(key);
    const k = Journal.keyOf(key);
    const entry = this.byKey.get(k);
    if (entry === undefined) throw new Error(`reissueAs before begin for ${k}`);
    const next = { ...entry, requestId, attempt };
    await this.persist(k, next);
    this.byKey.set(k, next);
  }

  /** Record the external resource the handler created, before its terminal is awaited. */
  async bind(key: StepKey, external: Readonly<Record<string, unknown>>): Promise<void> {
    if (this.readOnly) throw new JournalReadOnlyError(key);
    const k = Journal.keyOf(key);
    const entry = this.byKey.get(k);
    if (entry === undefined) throw new Error(`bind before begin for ${k}`);
    const next = { ...entry, external };
    await this.persist(k, next);
    this.byKey.set(k, next);
  }

  /** Record a hold's own binding, beside the first attempt's `external` rather than over it. */
  async hold(key: StepKey, hold: Readonly<Record<string, unknown>>): Promise<void> {
    if (this.readOnly) throw new JournalReadOnlyError(key);
    const k = Journal.keyOf(key);
    const entry = this.byKey.get(k);
    if (entry === undefined) throw new Error(`hold before begin for ${k}`);
    if (entry.state !== "pending")
      throw new Error(`hold on a settled entry for ${k}; a hold binds only a step whose outcome is still unknown`);
    // The seed check refuses a `hold` that is not crossable (L5024), so one written here would
    // publish an entry this journal's own reload refuses.
    assertCrossable(hold, `the hold binding of ${stepKeyString(key)}`);
    const next = { ...entry, hold };
    await this.persist(k, next);
    this.byKey.set(k, next);
  }

  /**
   * Record ONE OBSERVATION onto a pending entry, leaving it pending.
   *
   * The counterpart to {@link Journal.settle}, and deliberately not a variant of it. `settle` says
   * "this step has an answer, and every later activation may use it". This says "this is what the
   * world looked like, and it is history rather than an answer": the entry stays `pending`, so a
   * resume takes the live path and looks again. The two differ in exactly the property #1459 is
   * about, so they are two methods rather than one with a flag — a flag is how the next edit makes
   * an observation settle.
   *
   * DURABLE BEFORE IT IS VISIBLE, like every other transition here: the append is awaited before
   * the in-memory entry moves, so a store that refuses leaves the journal exactly as it was.
   */
  async observe(key: StepKey, value: unknown, at: number): Promise<JournalEntry> {
    if (this.readOnly) throw new JournalReadOnlyError(key);
    const k = Journal.keyOf(key);
    const entry = this.byKey.get(k);
    if (entry === undefined) throw new Error(`observe before begin for ${k}`);
    if (entry.state !== "pending")
      throw new Error(`observe on a settled entry for ${k}; an observation is what a step saw while it was still waiting`);
    // The same rule the result and the binding answer to. An observation is handed back to the
    // program's own predicate and is written to a durable store, so a value with no canonical form
    // can be neither — refused HERE, where the value is, rather than at a digest that cannot name it.
    assertCrossable(value, `the observation of ${stepKeyString(key)}`);
    const next: JournalEntry = {
      ...entry,
      observations: [...(entry.observations ?? []), { at, value: deepFreeze(value) }],
    };
    await this.persist(k, next);
    this.byKey.set(k, next);
    return next;
  }

  /**
   * Append the `settled` half.
   *
   * `facts.cancel` is for a scope that cancels siblings: the intent is recorded WITH the outcome
   * rather than after it, because a process dies between instructions and two appends are two
   * network operations however few keywords separate them. `facts.closed` is a `conclave`'s
   * membership disposition, for the same reason and with the same rule: it goes down with the
   * outcome or not at all.
   */
  async settle(
    key: StepKey,
    outcome:
      | { readonly status: "ok"; readonly result: unknown }
      | { readonly status: "failed"; readonly error: EntryError }
      | { readonly status: "cancelled" }
      | { readonly status: "refused"; readonly error: EntryError },
    endedAt: number,
    facts: {
      readonly cancel?: { readonly losers: readonly string[]; readonly issued: boolean };
      readonly closed?: boolean;
      readonly branchDigest?: string;
      readonly branches?: readonly string[];
    } = {},
  ): Promise<JournalEntry> {
    if (this.readOnly) throw new JournalReadOnlyError(key);
    const k = Journal.keyOf(key);
    const entry = this.byKey.get(k);
    if (entry === undefined) throw new Error(`settle before begin for ${k}`);
    const settled: JournalEntry = {
      ...entry,
      state: "settled",
      status: outcome.status,
      endedAt,
      ...(outcome.status === "ok" ? { result: outcome.result } : {}),
      ...(outcome.status === "failed" || outcome.status === "refused" ? { error: outcome.error } : {}),
      ...(facts.cancel !== undefined ? { cancel: facts.cancel } : {}),
      ...(facts.closed !== undefined ? { closed: facts.closed } : {}),
      ...(facts.branchDigest !== undefined ? { branchDigest: facts.branchDigest } : {}),
      // Only where `result` is not carrying them, so the two can never disagree.
      ...(outcome.status !== "ok" && facts.branches !== undefined ? { branches: facts.branches } : {}),
    };
    // AHEAD of the append, on the ok path only: a failure or a cancellation carries no result to
    // measure, and refusing to record that a step failed would lose more than it protects.
    if (this.resultBytes !== undefined && outcome.status === "ok") {
      const bytes = Buffer.byteLength(canonicalize(outcome.result ?? null), "utf8");
      if (bytes > this.resultBytes) throw new EffectResultTooLarge(k, bytes, this.resultBytes);
    }
    const recorded = await this.persist(k, settled);
    this.byKey.set(k, recorded);
    return recorded;
  }

  /**
   * Account for everything under a settled scope WITHOUT entering a branch.
   *
   * A settled scope is delivered from its own entry, so the branches are never walked — and an
   * entry nothing walks is an orphan, which on a migration means "the edit removed this step". The
   * branches were not removed; they were decided. So the subtree is marked consumed explicitly.
   *
   * A loser still sitting `pending` is settled `cancelled` in the same pass, because that is what
   * it is: the scope resolved without it. Settling the record is NOT the cancellation — the world
   * has to be told separately, which is what `cancel.issued` tracks — but leaving it pending would
   * make a resumed run try to recover work the scope already decided to abandon.
   */
  async consumeScope(
    scopeKeyString: string,
    endedAt: number,
    /**
     * Restrict the accounting to these branch keys.
     *
     * A resume passes nothing and takes the whole subtree, which is correct because the program
     * hash is unchanged and nothing under the scope can have been removed. A MIGRATION passes the
     * losers alone: the branches it does not name are walked instead, so that an effect the edited
     * source removed still shows up as an orphan rather than being accounted for by a scope that
     * never entered it.
     */
    only?: ReadonlySet<string>,
    /** Before a resumed scope settles, account only for the pending effects of this kind. */
    pendingKind?: JournalKind,
  ): Promise<readonly string[]> {
    const prefix = `${scopeKeyString}/b:`;
    const wanted = only === undefined ? undefined : new Set([...only].map((b) => `${prefix}${b}/`));
    const touched: string[] = [];
    for (const k of this.order) {
      if (!k.startsWith(prefix)) continue;
      if (wanted !== undefined && ![...wanted].some((w) => k.startsWith(w))) continue;
      const entry = this.byKey.get(k);
      if (pendingKind !== undefined && (entry?.kind !== pendingKind || entry.state !== "pending")) continue;
      this.consumed.add(k);
      touched.push(k);
      if (entry === undefined || entry.state !== "pending") continue;
      const cancelled: JournalEntry = { ...entry, state: "settled", status: "cancelled", endedAt };
      this.byKey.set(k, await this.persist(k, cancelled));
    }
    return touched;
  }

  /** Every entry, in append order. The journal is the prompt context for repair. */
  entries(): readonly JournalEntry[] {
    return this.order.map((k) => this.byKey.get(k)).filter((e): e is JournalEntry => e !== undefined);
  }

  get(key: StepKey): JournalEntry | undefined {
    return this.byKey.get(Journal.keyOf(key));
  }

  /**
   * Entries the current replay never looked up. On a migration these are the steps the edited
   * program removed, and what happens next depends on what they DID: a removed sleep is nothing,
   * a removed spawn leaks a live agent, a removed resolved checkpoint discards a human decision.
   */
  orphans(): readonly JournalEntry[] {
    return this.order
      .filter((k) => !this.consumed.has(k))
      .map((k) => this.byKey.get(k))
      .filter((e): e is JournalEntry => e !== undefined);
  }

  /**
   * How many EFFECTS this run has already dispatched, counted from what is recorded.
   *
   * The effect ceiling is a RUN bound (L4009, "Run effect ceiling reached") and the
   * interpreter's counter is per-instance, so without this a run got a fresh allowance at every
   * activation and a runaway loop that crashed periodically could never reach the ceiling. The
   * journal is the only thing that survives an activation, and it already holds the answer.
   *
   * Distinct KEYS, not entries: a dispatch writes a pending entry and then a settled one under the
   * same key, and the interpreter counts the dispatch once. A pending entry still counts — the
   * effect was performed, which is exactly why it was written before the handler was called.
   *
   * A `conclave` counts, because its open is a dispatch and the interpreter counts it as one; the
   * other scope kinds dispatch nothing of their own, so their entries do not.
   */
  dispatchedEffects(kind?: EffectKind): number {
    let n = 0;
    for (const e of this.byKey.values()) {
      if ((EFFECT_KINDS as readonly string[]).includes(e.kind) && (kind === undefined || e.kind === kind)) n += 1;
    }
    return n;
  }

  /** Start a fresh replay pass. */
  resetConsumed(): void {
    this.consumed.clear();
  }
}

/**
 * The run clock, per branch.
 *
 * `now()` is the maximum `endedAt` over the effects that causally precede the call, meaning the
 * ones this point actually awaited. Sequentially that is the previous effect's end; after joining
 * concurrent branches it is the maximum over all of them; inside a branch it is that branch's own
 * history. Deterministic under replay in every case, which is what makes "time advances only at
 * effect boundaries" a property of the design rather than a convention authors have to respect.
 *
 * A journal-wide max would NOT do: it would let a sibling branch's completion leak into a branch
 * that never awaited it, and live execution and replay would then disagree.
 */
export class RunClock {
  private value: number;
  private listeners?: ((now: number) => void)[];

  constructor(startedAt: number) {
    this.value = startedAt;
  }

  now(): number {
    return this.value;
  }

  /**
   * Observe every forward move of THIS clock. A `race` subscribes to each arm's clock, because an
   * in-flight effect that lands after the arm was cancelled advances the arm past the frontier,
   * and the cut has to be re-decided on the fact rather than left where the settle put it. A fork
   * does not inherit listeners: the subscriber asked about one branch, not its descendants — a
   * nested branch's history reaches the arm's own clock at the join, which fires this then.
   */
  onAdvance(fn: (now: number) => void): void {
    (this.listeners ??= []).push(fn);
  }

  /** Advance past an effect this branch awaited. Monotone: an out-of-order settle cannot rewind. */
  advance(endedAt: number): void {
    if (endedAt > this.value) {
      this.value = endedAt;
      if (this.listeners !== undefined) for (const l of this.listeners) l(this.value);
    }
  }

  /** A branch inherits its parent's clock at the moment it forks. */
  fork(): RunClock {
    return new RunClock(this.value);
  }

  /** Joining concurrent branches takes the maximum, so the join sees all of their histories. */
  join(branches: readonly RunClock[]): void {
    for (const b of branches) this.advance(b.now());
  }
}
