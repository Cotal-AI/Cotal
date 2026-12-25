/**
 * The version-2 entry for the driver's engine table: a run on the compiled engine, hosted.
 *
 * What this file owns is exactly the three decisions the engine leaves to its host, and nothing
 * the engine already decided:
 *
 *   - THE TRANSFORM STEP. The driver holds the author's source (a run record names the program an
 *     author wrote), so the module the engine executes is produced here, per attempt, by the pure
 *     `transform`. Nothing is cached: the transform re-validates, and a cached module would be a
 *     second answer to "what does this source compile to" with no way to notice the disagreement.
 *
 *   - THE EVALUATOR CHOICE, made by naming the worker entry and refusing every alternative. The
 *     entry comes from the compiled `@cotal-ai/lang` package, whose `lockdown()` and
 *     zero-endowment Compartment the engine suite grades. The host retains the bundled entry
 *     at initialization so a fresh worker does not need the old files. Evaluating the module in
 *     this process would either lock down the daemon's own realm or skip confinement,
 *     and both are decisions nobody made. A missing, unreadable or mismatched retained entry
 *     stops initialization and names the file and build step.
 *
 *   - WHERE THE EFFECTS LIVE. The driver's handler is a live object (sockets, a mesh client, a
 *     lease-bound appender), so the run uses the BRIDGED route: handler and durable store stay in
 *     this process, the thread forwards the seam over a MessagePort, and no credential enters the
 *     isolate that holds the program. The pending-entry-durable-before-the-effect ordering is the
 *     store's own await, unchanged, because the bridge preserves the async append contract.
 *
 * The driver's outcome contract is the walker's, so a failure that crosses the thread boundary is
 * rehydrated into the class `drive()` grades: L5010 back into `JournalAppendRejected` (from the
 * store failure this process itself just witnessed — the thread only reflected it), L5006 back into
 * `EffectResultTooLarge` (from the step, size and bound the thread reports, since that refusal
 * happens in the thread ahead of any append), L5012 back into `RunReleased`, and everything else
 * into an error carrying the same name, code and message it failed with inside the thread.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  EffectError,
  Cancelled,
  type RootCancellationSource,
  EffectResultTooLarge,
  Journal,
  JournalAppendRejected,
  RunReleased,
  RunHeld,
  assertNodeFloor,
  journalEntryKeyString,
  runInWorker,
  transform,
  type EffectHandler,
  type JournalEntry,
  type JournalStore,
  type RunPins,
  type EffectCeilings,
  type RunResult,
  type RunOptions,
  type WorkerRunFailed,
} from "@cotal-ai/lang";

/**
 * How often the host polls its own stop conditions (work horizon, pause) with NO bridge traffic to
 * ride on. The per-effect granularity the walker has does not come from this timer: every effect is
 * bracketed by durable appends, and the store below asks `shouldStop` on each one, so the flag is
 * current at every effect boundary the thread checks it at. What only the timer covers is a stop
 * with no append coming to carry it: one arriving in the worker's boot window, after the upfront
 * sample below but before the thread's first pre-effect check (measured: without the timer, one
 * effect the stop should have prevented is dispatched), and one arriving while an effect is parked
 * in this process for hours. The timer PUBLISHES; the run honours a published stop at its next
 * pre-effect check, which is `shouldStop`'s one reader in the language, on both engines. Two
 * consequences follow and are the language's own properties rather than this host's: a stop during
 * a long PURE stretch waits for the next effect boundary or the fuel refusal (L4013), and a stop
 * that lands after the run's LAST pre-effect check is published but never observed, on the walker
 * exactly as here (measured, both engines). A stop read at the fuel yield would be a change to
 * both engines, not to this host.
 */
const STOP_POLL_MS = 100;

interface EngineHostRequest {
  readonly source: string;
  readonly runId: string;
  readonly pins: RunPins;
  readonly handler: EffectHandler;
  readonly store: JournalStore;
  /** The activated prefix: recorded entries for a resume, empty for a fresh run. */
  readonly entries: readonly JournalEntry[];
  /** The journal's result bound (L5006). The journal it bounds is built in the thread, so it crosses as data. */
  readonly resultBytes?: number;
  readonly shouldStop: () => string | undefined;
  readonly beforeEffect?: RunOptions["beforeEffect"];
  readonly cancellation?: RootCancellationSource;
  readonly file?: string;
  readonly seed?: string;
  readonly effectCeiling?: number;
  readonly ceilings?: EffectCeilings;
  readonly stepBudget?: number;
  readonly onLog?: (line: { readonly scope: string; readonly values: readonly unknown[] }) => void;
}

function captureWorkerEntry(): URL {
  let file = "@cotal-ai/lang/dist/engine/worker-entry.retained.js";
  try {
    const entry = import.meta.resolve("@cotal-ai/lang/engine/worker-entry");
    file = fileURLToPath(new URL("worker-entry.retained.js", entry));
    const bytes = readFileSync(file);
    const newline = bytes.indexOf(0x0a);
    const { version } = JSON.parse(readFileSync(new URL("../../package.json", entry), "utf8"));
    const code = bytes.subarray(newline + 1);
    const digest = createHash("sha256").update(code).digest("hex");
    if (newline < 0 || !code.length || typeof version !== "string" || !version.trim()
      || bytes.subarray(0, newline).toString("utf8") !== `// retained worker ${JSON.stringify(version)} ${digest}`)
      throw new Error("the artifact does not match the installed language package or its build checksum");
    return new URL(`data:text/javascript;base64,${code.toString("base64")}`);
  } catch (cause) {
    throw new Error(`Could not load the retained workflow worker at ${file}. Rebuild it with \`pnpm --filter @cotal-ai/lang build\` or reinstall the release.`, { cause });
  }
}

const capturedWorkerEntry = captureWorkerEntry();

/** Use the stock entry captured and checked at host initialization. */
export function resolveWorkerEntry(): URL {
  return capturedWorkerEntry;
}

/**
 * A store wrapper that remembers the failure it threw, so the class the thread reports back as
 * L5010 can be rebuilt from the facts THIS process witnessed rather than parsed out of a message.
 */
class WitnessedStore implements JournalStore {
  failure?: { entry: JournalEntry; reason: Error };

  /** `beforeAppend` is the stop check riding the append: every effect begins with a pending append
   *  and ends with a settled one, so asking here is the walker's own between-effects granularity. */
  constructor(
    private readonly inner: JournalStore,
    private readonly beforeAppend: () => void,
  ) {}

  async append(entry: JournalEntry): Promise<void> {
    this.beforeAppend();
    try {
      await this.inner.append(entry);
    } catch (e) {
      this.failure = { entry, reason: e as Error };
      throw e;
    }
  }
}

function rehydrate(failed: WorkerRunFailed, store: WitnessedStore): Error {
  switch (failed.class) {
    case "rejected":
      // The append that failed happened in this process; the thread's L5010 is its reflection. A
      // reflection with no witnessed failure behind it means the two sides disagree about what
      // happened, and that is said rather than papered over with a parsed message.
      if (store.failure === undefined) {
        return new Error(
          `the engine thread reported L5010 (journal append rejected) but this host's store recorded no failed append; the run cannot be graded: ${failed.message}`,
        );
      }
      return new JournalAppendRejected(journalEntryKeyString(store.failure.entry), store.failure.entry.state, store.failure.reason);
    case "too-large":
      return new EffectResultTooLarge(failed.stepKey, failed.bytes, failed.bound);
    case "cancelled":
      return new Cancelled(failed.reason);
    case "released":
      return new RunReleased(failed.reason, failed.pending === true, failed.handover === true);
    case "held":
      return new RunHeld(failed.step, failed.reason, failed.pending);
    // An effect failure carries its domain across whole, because callers branch on `kind` exactly as
    // they do when the walker raises the same class in-process.
    case "effect":
      return new EffectError(failed.code, failed.kind, failed.message, failed.detail);
    case "error": {
      const e = new Error(failed.message);
      e.name = failed.name;
      if (failed.code !== undefined) (e as Error & { code?: string }).code = failed.code;
      return e;
    }
  }
}

/** Run or resume a program on the compiled engine, with the walker's `RunResult`. */
export async function runOnHostedEngine(req: EngineHostRequest): Promise<RunResult> {
  // The floor the engine itself enforces in the thread, asked here first: a driver below it must
  // refuse BEFORE it stamps a fresh run with a version it cannot execute.
  assertNodeFloor(process.versions.node);
  const entry = resolveWorkerEntry();
  const { module } = transform(req.source, req.file !== undefined ? { file: req.file } : {});
  // Assigned right after the worker exists; every append comes FROM that worker, so no check can
  // fire before the assignment. Publishing is idempotent and the reason is read where the run has
  // always read it.
  let publish: (reason: string) => void = () => {};
  const store = new WitnessedStore(req.store, () => {
    const reason = req.shouldStop();
    if (reason !== undefined) publish(reason);
  });

  const worker = runInWorker(
    {
      source: req.source,
      module,
      runId: req.runId,
      handler: "bridged",
      pins: req.pins,
      entries: req.entries,
      ...(req.resultBytes !== undefined ? { resultBytes: req.resultBytes } : {}),
      ...(req.file !== undefined ? { file: req.file } : {}),
      ...(req.seed !== undefined ? { seed: req.seed } : {}),
      ...(req.effectCeiling !== undefined ? { effectCeiling: req.effectCeiling } : {}),
      ...(req.ceilings !== undefined ? { ceilings: req.ceilings } : {}),
      ...(req.stepBudget !== undefined ? { stepBudget: req.stepBudget } : {}),
    },
    {
      entry,
      bridge: {
        handler: req.handler,
        store,
        ...(req.beforeEffect !== undefined ? {
          // The thread reads a stop where checkStop publishes it, so the stop is current on both sides of
          // the policy, and a stop check that throws is never blamed on the policy.
          beforeEffect: async (kind: Parameters<NonNullable<RunOptions["beforeEffect"]>>[0]) => {
            if (checkStop()) return undefined;
            const reason = await req.beforeEffect!(kind);
            checkStop();
            return reason;
          },
        } : {}),
      },
      ...(req.onLog !== undefined ? { onLog: req.onLog } : {}),
    },
  );
  publish = (reason) => worker.stop(reason);
  const unsubscribe = req.cancellation?.subscribe((reason) => worker.cancel(reason));

  // A horizon that passed before the run began is published before the thread's first pre-effect
  // check, so the run stops with ZERO effects — the same answer the walker gives.
  const already = req.shouldStop();
  if (already !== undefined) worker.stop(already);

  // The host's stop conditions with no bridge traffic to ride on; see STOP_POLL_MS. The callback
  // runs on the timer's own stack, where a throwing `shouldStop` would otherwise become an
  // UNCAUGHT exception that bypasses every catch the driver holds and leaves the worker running -
  // the walker route surfaces the same throw inside the driver's try, so this route must answer
  // the same way: stop the run, and re-raise the fault from the await below, on the caller's
  // stack. (The same throw at an append boundary already answers honestly: the store's
  // before-append check rejects that append, and the run is graded through the L5010 path.)
  let pollFault: unknown;
  const checkStop = (): boolean => {
    try {
      const reason = req.shouldStop();
      if (reason !== undefined) worker.stop(reason);
      return reason !== undefined;
    } catch (e) {
      pollFault = e ?? new Error("the host's stop check threw a falsy value");
      clearInterval(poll);
      worker.stop("the host's stop check itself threw; the driver re-raises the fault");
      return true;
    }
  };
  const poll = setInterval(checkStop, STOP_POLL_MS);

  try {
    const result = await worker.done;
    if (pollFault !== undefined) throw pollFault;
    if (!result.ok) throw rehydrate(result, store);
    return {
      value: result.value,
      journal: new Journal({ run: req.runId, entries: result.entries }),
      programHash: result.programHash,
      pins: result.pins,
      steps: result.steps,
    };
  } finally {
    unsubscribe?.();
    clearInterval(poll);
  }
}
