import {
  discardLaunchArtifacts,
  ownedLaunchArtifactDirs,
  reclaimWithChild,
  registry,
  SpawnRefused,
  type AgentHandle,
  type AttachSession,
  type LaunchSpec,
  type Runtime,
  type RuntimeKind,
  type RuntimeProvider,
  type RuntimeReference,
  rejectionText,
} from "@cotal-ai/core";
import { CustodialPtyRuntime } from "./custodial-pty.js";
import { LegacyPtyRuntime } from "./pty.js";
import { ScopedPtyRuntime, type SeatAssignmentSource } from "./scoped-pty.js";
import { unsupportedTransport, userServiceTopology } from "@cotal-ai/seat";
import { manifestExtensionNames, materializeFromManifest, runtimeInstallHint } from "@cotal-ai/workspace";

export type { Runtime, RuntimeKind, AgentHandle, AttachSession } from "@cotal-ai/core";

/** Creating a seat handle can cross a private executor boundary. The runtime plugin interface
 * remains synchronous; the Manager waits for ownership before it exposes the new handle. */
export type ExecutionRuntime = Omit<Runtime, "spawn" | "spawnDelegated" | "adopt" | "reserve"> & {
  spawn(...args: Parameters<Runtime["spawn"]>): AgentHandle | Promise<AgentHandle>;
  spawnDelegated?(...args: Parameters<NonNullable<Runtime["spawnDelegated"]>>): AgentHandle | Promise<AgentHandle>;
  adopt?(...args: Parameters<NonNullable<Runtime["adopt"]>>): AgentHandle | Promise<AgentHandle>;
  reserve?(): RuntimeReference | Promise<RuntimeReference>;
};

export interface RuntimeExecution {
  defaultRuntime: ExecutionRuntime;
  loadRuntime(kind: string): Promise<ExecutionRuntime>;
}

export async function materializeSeatRuntime(asked: string, version: string, localLaunch = false): Promise<void> {
  if (!manifestExtensionNames("runtime").includes(asked)) throw new Error(runtimeInstallHint(asked));
  await materializeFromManifest<RuntimeProvider>({ kind: "runtime", name: asked }, { hint: ref => runtimeInstallHint(ref.name), expectedGeneration: version, localLaunch });
}

/** Adopt a durable handle, or refuse by name when this runtime has no adopt method. */
export function requireRuntimeAdopt(runtime: Runtime, reference: RuntimeReference): AgentHandle;
export function requireRuntimeAdopt(runtime: ExecutionRuntime, reference: RuntimeReference): AgentHandle | Promise<AgentHandle>;
export function requireRuntimeAdopt(runtime: ExecutionRuntime, reference: RuntimeReference): AgentHandle | Promise<AgentHandle> {
  if (typeof runtime.adopt !== "function")
    throw new Error(`runtime "${runtime.kind}" does not support adopt`);
  return runtime.adopt(reference);
}

/** What a {@link CustodialRuntime.reap} proved. `absent`: the custody record for that reference
 *  could not be read. That is a statement about ADDRESSABILITY, not about liveness, and the two are
 *  not the same fact: a custodian that dies after spawning its child and before writing the record
 *  leaves a LIVE seat and no record, and a stale or wrong reference looks for a record that exists
 *  at a different path. `reaped`: every process the record named was signalled and verified gone, or
 *  found already gone by identity. Only `reaped` proves anything about a process. */
export type RuntimeReapEvidence = { outcome: "absent" } | { outcome: "reaped"; detail: string };

/** A reap that could not PROVE the seat gone, thrown by {@link requireRuntimeReap} on an `absent`
 *  outcome so no caller can render it as a disposal it did not make. Carries the reference so the
 *  operator has the one thing that lets them go look: what to search for. */
export class RuntimeReapUnproven extends Error {
  readonly reference: RuntimeReference;
  constructor(runtimeKind: string, reference: RuntimeReference) {
    super(
      `runtime "${runtimeKind}" holds no custody record for ${reference.kind}:${reference.id}, so the seat it addresses is NOT proved gone; ` +
        `a custodian that died before writing its record leaves a live seat behind this same outcome`,
    );
    this.name = "RuntimeReapUnproven";
    this.reference = reference;
  }
}

/**
 * A runtime that OWNS the processes it starts, durably enough to address them after the manager
 * that started them is gone.
 *
 * This is deliberately NOT on the core {@link Runtime} contract. Core hosts the extension contracts
 * so that any backend can implement them, and these two cannot be implemented by a backend that
 * delegates to an external surface: `tmux`, `cmux`, `orca` and `herdr` do not own a process to
 * signal or a custody record to pre-mint against, so the methods would have no meaning for them
 * rather than merely no implementation. `adopt` stays on the generic contract because "reattach to
 * a handle you created" is something a delegating backend could one day mean.
 *
 * `reserve` mints the custody reference BEFORE any process exists, so the caller can record it
 * durably and hand the same reference to `spawn`; the reference then precedes the processes it
 * addresses. `reap` signals only a process whose identity it verifies against its own record,
 * proves the seat and the work covered by its custody mechanism gone, and forgets the record.
 * Legacy PTY reap covers the original process group, not detached sessions; automatic restart
 * requires the separate Runtime.reapWork guarantee.
 */
export interface CustodialRuntime extends Runtime {
  reserve(): RuntimeReference;
  /** Also removes the launch artifacts (core launch-artifacts) the custody record still lists, once
   *  the seat is proved gone, even when another manager launched it. */
  reap(reference: RuntimeReference): Promise<RuntimeReapEvidence>;
}

/** Whether this backend custodies its own processes. Both methods are required together: a runtime
 *  that could mint references but never prove them gone would have the manager record references no
 *  successor can act on, which is worse than recording none. */
export function isCustodialRuntime(runtime: Runtime): runtime is CustodialRuntime;
export function isCustodialRuntime(runtime: ExecutionRuntime): runtime is ExecutionRuntime & { reserve: NonNullable<ExecutionRuntime["reserve"]>; reap: CustodialRuntime["reap"] };
export function isCustodialRuntime(runtime: ExecutionRuntime): boolean {
  const r = runtime as Partial<CustodialRuntime>;
  return typeof r.reserve === "function" && typeof r.reap === "function";
}

/** Reap an orphaned custody by reference, or refuse by name when this runtime does not custody its
 *  own processes. Absent means REFUSE, never "assume gone": the lifecycle stays held rather than
 *  retiring over a live seat. */
export async function requireRuntimeReap(
  runtime: ExecutionRuntime,
  reference: RuntimeReference,
): Promise<{ outcome: "reaped"; detail: string }> {
  if (typeof (runtime as Partial<CustodialRuntime>).reap !== "function")
    throw new Error(`runtime "${runtime.kind}" does not support reap; the orphaned process for ${reference.kind}:${reference.id} cannot be proved gone`);
  const evidence = await (runtime as CustodialRuntime).reap(reference);
  // The refusal this function's contract promises, made structural: `absent` never leaves here, so
  // the return type carries no branch a caller could render as success. Placing it at the callsites
  // instead left each one free to describe an unread record as a reaped process, which is what both
  // of them did.
  if (evidence.outcome === "absent") throw new RuntimeReapUnproven(runtime.kind, reference);
  return evidence;
}

/**
 * The built-in `pty` runtime on every platform. It spawns in-process and never starts a custodian
 * (#1391). On Linux it still adopts and reaps seats that an earlier `CustodialPtyRuntime` launched,
 * so a manager can drain custody records left by a pre-repair manager. It has no `reserve`, so the
 * manager records no custody reference for a new spawn.
 */
class PtyRuntime extends LegacyPtyRuntime {
  private custodial?: CustodialPtyRuntime;

  private legacyCustody(): CustodialPtyRuntime {
    if (process.platform !== "linux") throw unsupportedTransport();
    return (this.custodial ??= new CustodialPtyRuntime());
  }

  override adopt(reference: RuntimeReference): AgentHandle {
    return this.legacyCustody().adopt(reference);
  }

  reap(reference: RuntimeReference): Promise<RuntimeReapEvidence> {
    return this.legacyCustody().reap(reference);
  }
}

/** How a manager picks its backend. `auto` is the deterministic default — always `pty`. External
 *  runtimes are never auto-selected; choose one explicitly, which resolves
 *  the integration from the registry and fails loud if it isn't imported. No fallbacks. */
export type RuntimeMode = RuntimeKind | "auto";

/** How a Manager may place scoped seats: their assignment, and whether it is a supervised hosted unit. */
export type SeatPlacementSource = { assignment: SeatAssignmentSource; supervised: boolean };

/** A pooled Manager gets no placement source, so it keeps the in-process pty runtime: its seats never
 *  sit under a local custodian. */
export function seatAssignment(config: { pooled: boolean; space: string; supervised: boolean }, instance: () => string): SeatPlacementSource | undefined {
  return config.pooled ? undefined : { assignment: () => ({ space: config.space, managerInstanceId: instance() }), supervised: config.supervised };
}

/** Build the runtime a manager will spawn through. `pty` ships with the manager and is what `auto`
 *  resolves to. Every other name resolves a self-registered {@link RuntimeProvider}; an explicit
 *  provider that is absent or unreachable throws, never a silent fallback to pty. */
export function createRuntime(mode: RuntimeMode, session: string, seats?: SeatPlacementSource): Runtime {
  return ownLaunchArtifacts(createBackend(mode, session, seats));
}

/** The bundled Linux node-pty can import on musl but crash the manager on its first spawn. */
export function ptyPlatformRefusal(): string | undefined {
  if (process.platform !== "linux") return undefined;
  const report = process.report as NodeJS.ProcessReport & { excludeNetwork: boolean };
  const { excludeNetwork } = report;
  report.excludeNetwork = true;
  try {
    const { header } = report.getReport() as { header: { glibcVersionRuntime?: string; glibcVersionCompiler?: string } };
    // A statically linked glibc Node may only report the compiler's glibc version.
    const glibc = header.glibcVersionRuntime ?? header.glibcVersionCompiler;
    if (typeof glibc === "string" && /^\d+\.\d+(?:\.\d+)*$/.test(glibc)) return undefined;
  } finally { report.excludeNetwork = excludeNetwork; }
  return "Cotal's built-in PTY runtime requires glibc on Linux. Alpine and other musl distributions cannot start this runtime. Use a glibc distribution or container such as Debian, Ubuntu, or Fedora.";
}

function createBackend(mode: RuntimeMode, session: string, seats?: SeatPlacementSource): Runtime {
  const kind: RuntimeKind = mode === "auto" ? "pty" : mode;
  if (kind === "pty") {
    // node-pty's native spawn-helper hangs before exec under Bun — it never becomes the child, so
    // every agent wedges at "starting…" with no error. Fail loud rather than silently break the mesh:
    // the pty runtime is Node-only. External runtimes drive their own CLIs (no node-pty), so they're fine.
    if (process.versions.bun)
      throw new Error(
        `the pty runtime requires Node.js - the manager is running under Bun (v${process.versions.bun}), ` +
          `where @lydell/node-pty's spawn-helper hangs before exec and every agent wedges at "starting…". ` +
          `Run the manager under node, or install and select an external runtime.`,
      );
    const refusal = ptyPlatformRefusal();
    if (refusal) throw new Error(refusal);
    // Inside a user service (a hosted Manager unit) a stop of that service would end an in-process
    // terminal seat, so terminal seats go under a scoped custodian there; a supervised unit decides
    // per launch, so a read that cannot tell refuses only a new terminal seat. Anywhere else, as before.
    if (seats && process.platform === "linux") {
      const topology = userServiceTopology();
      if (topology.state === "unknown")
        console.error(`! seat placement: could not tell whether this Manager runs inside a systemd user service (${topology.reason}); ${seats.supervised ? "new terminal seats are refused until it can" : "terminal seats stay in this process, as before"}`);
      if (seats.supervised || topology.state === "inside") return new ScopedPtyRuntime(seats.assignment, undefined, seats.supervised);
    }
    return new PtyRuntime();
  }
  let provider: RuntimeProvider;
  try {
    provider = registry.resolve<RuntimeProvider>("runtime", kind);
  } catch {
    throw new Error(
      `unknown runtime "${kind}" - install its integration with \`cotal ext add <npm-package>\`, or import it in this composition root`,
    );
  }
  if (!provider.available())
    throw new Error(`${kind} runtime requested but it is not reachable`);
  return provider.create({ session });
}

/**
 * The launcher's half of core launch-artifacts, installed on every runtime this module creates so it
 * holds for every backend: a spec's private files are removed only once the runtime has proved its
 * child gone.
 *
 * - A custodial runtime (one with `reserve` and `reap`; the built-in pty is not one) hands the files
 *   to the seat's custodian, the parent of the child: it removes them when it sees that child exit,
 *   so they go on exit, stop and the custodian's own unattended timeout whether or not any manager
 *   is still alive. The runtime removes them on a refusal made before any process existed. The end
 *   of this manager's attach stream proves nothing, since a custodian that dies leaves its child
 *   running, so nothing here listens to it. Its reap, once it proves the seat gone, removes what the
 *   custody record still lists, which covers a custodian killed before its child exited and a
 *   removal that failed.
 * - Any other runtime, the built-in pty included, gets the spec through core `reclaimWithChild`, so
 *   a watcher beside the child removes the files once the child is gone even when this manager was
 *   killed. This manager also discards on the exit its attach session streams (the in-process pty).
 *   One that cannot attach (tmux, cmux, orca, herdr) is polled through `status()`, and its
 *   `waitForExit`, the proof every stop already awaits, confirms the exit before the files go.
 * - A spawn that throws {@link SpawnRefused} failed before it handed the spec's command to anything
 *   that could start it, so its files go at once. Any other throw is not proof that nothing
 *   started (a backend can fail after its child is up), so its files stay for the child's watcher,
 *   or for the OS temp reaper when no child started.
 * - A removal that fails is tried again every few seconds until it succeeds.
 */
function ownLaunchArtifacts(runtime: Runtime): Runtime {
  if (isCustodialRuntime(runtime)) return runtime;
  const spawn = runtime.spawn.bind(runtime);
  runtime.spawn = (name, spec, cwd, reference) => {
    let launch: LaunchSpec;
    try {
      launch = reclaimWithChild(spec);
    } catch (error) {
      removeOwned(name, ownedLaunchArtifactDirs(spec.artifacts));
      throw new SpawnRefused(rejectionText(error));
    }
    let handle: AgentHandle;
    try {
      handle = spawn(name, launch, cwd, reference);
    } catch (e) {
      if (e instanceof SpawnRefused) removeOwned(name, spec.artifacts);
      throw e;
    }
    try {
      if (spec.artifacts?.length) discardOnExit(name, handle, spec.artifacts);
    } catch (error) {
      if (error instanceof SpawnRefused) throw new Error(rejectionText(error), { cause: error });
      throw error;
    }
    return handle;
  };
  return runtime;
}

/** How often a handle with no exit stream is asked whether its child has exited, and how often a
 *  failed removal is tried again. */
const EXIT_POLL_MS = 5_000;

/** Remove artifacts whose child is proved gone or never started. Ownership ends when the removal
 *  succeeds, not when it is tried: a failure keeps a timer retrying it. */
export function removeOwned(name: string, artifacts: readonly string[] | undefined): void {
  if (!artifacts?.length) return;
  let retry: ReturnType<typeof setInterval> | undefined;
  const attempt = () => {
    try {
      discardLaunchArtifacts(artifacts);
    } catch (e) {
      if (!retry) {
        console.error(`! ${name}: ${rejectionText(e)}; trying again every ${EXIT_POLL_MS / 1000}s`);
        retry = setInterval(attempt, EXIT_POLL_MS);
        retry.unref();
      }
      return;
    }
    clearInterval(retry);
  };
  attempt();
}

function discardOnExit(name: string, handle: AgentHandle, artifacts: readonly string[]): void {
  let done = false;
  // Both the watcher and wrapped waitForExit can finish; cleanup must stay idempotent.
  const finish = () => {
    if (done) return;
    done = true;
    removeOwned(name, artifacts);
  };
  // Wrapped, never called at spawn: a runtime bounds its wait for a stop (tmux gives up after
  // seconds), so a wait started at spawn would give up on every seat that outlives that bound.
  const wait = handle.waitForExit?.bind(handle);
  if (wait) handle.waitForExit = () => wait().then(finish);
  watchProvedExit(handle, finish, () => !done);
}

/** Call `onExit` once the runtime proves `handle`'s child gone, until `watching` turns false. A
 *  handle with no exit stream is polled through `status()` and its `waitForExit` confirms the exit,
 *  so a seat that ends on its own is seen as well as one that is stopped. Returns false when the
 *  handle can do neither, so no exit of its child will ever be seen. */
export function watchProvedExit(handle: AgentHandle, onExit: () => void, watching: () => boolean): boolean {
  let session: AttachSession;
  try {
    session = handle.attach();
  } catch {
    return pollProvedExit(handle, onExit, watching, EXIT_POLL_MS);
  }
  let finished = false;
  let unsubscribe: (() => void) | undefined;
  const finish = () => {
    if (finished) return;
    finished = true;
    unsubscribe?.();
    if (watching()) onExit();
  };
  unsubscribe = session.onExit(finish);
  // A session may replay its exit during subscription, before returning its disposer.
  if (finished) unsubscribe();
  // A child that exited before the subscription may fire no event for it.
  else if (handle.status() === "exited") finish();
  return true;
}

/** Call `onExit` once `handle`'s `status()`, read every `pollMs`, says its child exited and its
 *  `waitForExit` confirms it, until `watching` turns false. Returns false when the handle has no
 *  `waitForExit`, so no exit of its child can be proved. */
export function pollProvedExit(handle: AgentHandle, onExit: () => void, watching: () => boolean, pollMs: number): boolean {
  if (!handle.waitForExit) return false;
  let waiting = false;
  const poll = setInterval(() => {
    if (!watching()) {
      clearInterval(poll);
      return;
    }
    if (waiting) return;
    const proof = exitProof(handle);
    if (!proof) return;
    waiting = true;
    proof.then(
      () => {
        clearInterval(poll);
        if (watching()) onExit();
      },
      () => {
        waiting = false;
      },
    );
  }, pollMs);
  poll.unref();
  return true;
}

/** `handle`'s `waitForExit` once its `status()` says its child exited, or undefined while the child
 *  runs, while `status()` throws, or when the handle has no `waitForExit`. */
export function exitProof(handle: AgentHandle): Promise<void> | undefined {
  const wait = handle.waitForExit?.bind(handle);
  if (!wait) return undefined;
  let exited: boolean;
  try {
    exited = handle.status() === "exited";
  } catch {
    return undefined;
  }
  // Called from a continuation so a wait that throws becomes a rejection.
  return exited ? Promise.resolve().then(wait) : undefined;
}
