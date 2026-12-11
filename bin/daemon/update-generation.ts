/** A replacement updater observes activation. The daemon remains the sole automatic restart owner. */
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { CommandFailure, findMesh, homeCotalDir } from "@cotal-ai/workspace";
import { BROKER_PROBE_MS, brokerUnavailable } from "./broker-reachability.js";
import { openVerified, queryDaemon } from "./client.js";
import { daemonPaths, EndpointRefusal, type DaemonPaths } from "./endpoint.js";
import { installedDaemonIdentity, linuxMissingProgram, reconcileMissingShellRuntime, requestInstalledDaemon, unitReceiptFile } from "./install.js";
import { daemonManagerIntentFile } from "./manager.js";
import { foreignDaemonUpdateReport } from "./guidance.js";
import type { DaemonStatus, HostedManager } from "./protocol.js";
import { retainedContinuity, retainedObservations, retainedOccurrence, type ServiceOccurrence } from "./update-retained.js";
import { observeUpdateDaemon } from "./update-lifetime.js";

export const legacyMachineConnectionNotice = "machine daemon: registration was kept; connections were re-established once";

export function legacyMachineConnectionVersion(version: string): boolean {
  return process.platform === "linux" && (version === "0.192.0" || version === "0.193.1");
}

/** Test hooks: the installed-service check, the daemon query and the wait bound. */
interface GenerationWaitProbe {
  readonly installed?: () => boolean;
  readonly query?: typeof queryDaemon;
  readonly timeoutMs?: number;
  /** A child whose parent will print the same line waits without printing it. */
  readonly quiet?: boolean;
  /** The publishing updater reports disconnected Managers after its child succeeds. */
  readonly reportConnection?: boolean;
  /** A reconcile child can defer independent confirmation to the publishing updater. */
  readonly parentConfirmsBroker?: boolean;
  /** A verified manual reconcile child has authority to release the already fenced Linux daemon. */
  readonly restartPrepared?: boolean;
  /** The target's own activation in a retain-hosted update: the Managers it kept, as read before the cut. */
  readonly retained?: import("./update-retained.js").RetainedCut;
  /** Called when the retained Managers settled on local proof only: the printed line, the service occurrence the
   *  step pinned, whether the service runs a separate worker, and the version the answering service reported. */
  readonly retainedLocal?: (line: string, settled: { pin: ServiceOccurrence; workerMode: boolean; workerVersion: string }) => void;
  /** Test hook for the retain step: the service occurrence behind the status just read. */
  readonly occurrence?: (paths: DaemonPaths, status: DaemonStatus) => Promise<{ occurrence: ServiceOccurrence; workerMode: boolean } | undefined>;
  readonly lifecycle?: (paths: DaemonPaths, remaining: () => number, onStartupProgress: () => void) => Promise<{
    poll(remainingMs: number): Promise<boolean | void>;
    close(): void;
  }>;
}

export function isDaemonStatusInterrupted(error: unknown): boolean {
  return error instanceof Error && !(error instanceof EndpointRefusal) && (
    ["daemon closed the connection without a reply", "timed out waiting for the daemon's reply"].includes(error.message) ||
    ["ECONNRESET", "EPIPE"].includes((error as NodeJS.ErrnoException).code ?? "") || error.message.startsWith("timed out connecting to ")
  );
}

function needsBrokerConfirmation(manager: HostedManager): boolean {
  return manager.state === "restarting" && manager.connection !== undefined;
}

async function managerContinuitySettled(manager: HostedManager, deadline: number, parentConfirmsBroker: boolean): Promise<boolean> {
  if (manager.state === "answering") return true;
  if (!needsBrokerConfirmation(manager)) return false;
  if (parentConfirmsBroker) return true;
  if (Date.now() + BROKER_PROBE_MS >= deadline) return false;
  try {
    // The publishing process uses its own registry and network, not an address supplied by the
    // replacement or a probe run under the replacement service's environment.
    const entry = findMesh(manager.space);
    return !!entry && await brokerUnavailable(entry.server, entry.tlsRequired === true) && Date.now() < deadline;
  } catch { return false; }
}

function reportDisconnectedManagers(managers: readonly HostedManager[]): void {
  for (const { space, connection } of managers) {
    if (connection) console.warn(`machine daemon: hosted Manager for ${space} is not connected: ${connection.reason}`);
  }
}

export function waitForHostedGeneration(paths: DaemonPaths, version: string, spaces: readonly string[], reportConnection: boolean, parentConfirmsBroker: boolean): Promise<DaemonStatus | undefined> {
  return observeConvergence(paths, version, { quiet: true, reportConnection, parentConfirmsBroker }, spaces);
}

function convergenceProgress(version: string, bound: number) {
  let deadline = performance.now() + bound;
  const advance = () => { deadline = performance.now() + bound; };
  const stages = ["preparing activation", "preparing the worker runtime", "worker runtime retained",
    "systemd started the worker process", "worker authenticated", "worker initialized", "Daemon worker verified retained Managers"];
  let daemonHighWater = 0;
  const highWater = new Map<string, number>();
  const stopping = new Set<string>();
  const stopCounts = new Map<string, number>();
  return {
    remaining: () => Math.max(0, deadline - performance.now()),
    advance,
    /** How many times the background service began stopping each Manager during this wait. */
    stops: (): ReadonlyMap<string, number> => stopCounts,
    daemon(status: DaemonStatus) {
      const generation = status.generation;
      const stage = status.version === version ? stages.length + 1
        : generation?.installed === version ? stages.indexOf(generation.waiting.replace(`Daemon worker ${version}: `, "")) + 1 : 0;
      if (stage <= daemonHighWater) return;
      daemonHighWater = stage;
      advance();
    },
    /** The number of the restart this observation renews the window for: the daemon began stopping the Manager and fewer
     *  than `waitedRestartsPerSpace` earlier stops of it renewed the window. The relaunch counts its startup afresh. */
    manager(space: string, manager: HostedManager | undefined, settled: boolean): number | undefined {
      let restart: number | undefined;
      if (manager?.state !== "stopping") stopping.delete(space);
      else if (!stopping.has(space)) {
        stopping.add(space);
        const waited = (stopCounts.get(space) ?? 0) + 1;
        stopCounts.set(space, waited);
        if (waited <= waitedRestartsPerSpace) {
          highWater.delete(space);
          advance();
          restart = waited;
        }
      }
      const count = manager?.state === "starting" ? manager.startup?.progress : undefined;
      const reached = settled ? Infinity : typeof count === "number" && Number.isSafeInteger(count) ? count : 0;
      if (reached > (highWater.get(space) ?? 0)) {
        highWater.set(space, reached);
        advance();
      }
      return restart;
    },
  };
}

export async function waitForInstalledDaemonGeneration(version: string, probe: GenerationWaitProbe = {}): Promise<void> {
  // Resolving the Windows daemon pipe loads a native DLL. With no service receipt, there
  // is nothing to wait for, and the updater may still need to replace that DLL on rollback.
  if (process.platform === "win32" && !probe.installed &&
      !lstatSync(unitReceiptFile({ state: join(homeCotalDir(), "daemon") }), { throwIfNoEntry: false })) return;
  let paths;
  try { paths = daemonPaths(); }
  catch (error) {
    if (error instanceof EndpointRefusal && error.code === "NO_RUNTIME_DIR") return;
    throw error;
  }
  // Foreground daemons and another installation keep their existing update behavior.
  if (probe.installed) {
    if (!probe.installed()) return;
  } else {
    if (!existsSync(unitReceiptFile(paths))) return;
    reconcileMissingShellRuntime(paths);
    if (process.platform === "linux" && linuxMissingProgram(paths)) throw new CommandFailure("refused", "CONFLICT", "the recorded daemon program is missing", { remedy: "run `cotal daemon install` from a working Cotal installation to repair the recorded service" });
    const installation = installedDaemonIdentity(paths);
    if (!installation.same) {
      if (!probe.quiet) console.log(foreignDaemonUpdateReport(installation.installedEntry));
      return;
    }
  }
  await observeConvergence(paths, version, probe);
}

/** How the wait line starts. Smoke checks that look for the line match on this, so a rewording breaks them in one place. */
export const daemonWaitLineStart = "machine daemon: waiting for Cotal ";

/** The line printed while an update waits for the installed daemon and its hosted Managers. */
export function daemonWaitLine(version: string, seconds: number, continuityCheck: boolean): string {
  return `${daemonWaitLineStart}${version} and its hosted Managers${continuityCheck ? " before the continuity check" : ""} (${seconds}s without progress)`;
}

/** Stops of one hosted Manager by the background service that the wait renews its window for. */
const waitedRestartsPerSpace = 2;

/** Printed once for each stop the wait renews for. The daemon, not the update, restarts the Manager. */
function hostedRestartLine(space: string, restart: number): string {
  return `machine daemon: the hosted Manager for ${space} made no startup progress, so the background service is stopping it to start it again; this update waits for it (${restart} of ${waitedRestartsPerSpace})`;
}

/** What a failed wait appends after the background service stopped Managers during it, and the remedy that replaces today's then. */
function hostedRestartFailure(stops: ReadonlyMap<string, number>): { note: string; remedy: string } {
  const counts = [...stops.values()];
  const total = counts.reduce((sum, count) => sum + count, 0);
  if (total === 0) return { note: "", remedy: "read `cotal daemon status` and the recorded daemon user service, restore the daemon and its hosted Managers, then run `cotal update` again" };
  const times = total === 1 ? "once" : total === 2 ? "twice" : `${total} times`;
  return {
    note: counts.length === 1 ? `; the background service restarted it ${times} during this update` : `; the background service restarted hosted Managers ${total} times during this update`,
    remedy: "run `cotal daemon status`; when its hosted Managers answer, run `cotal update` again",
  };
}

/** The authenticated lock holder around a status read, with the owner-issued worker id the reply carried. */
async function serviceOccurrence(paths: DaemonPaths, status: DaemonStatus): Promise<{ occurrence: ServiceOccurrence; workerMode: boolean } | undefined> {
  const holder = await observeUpdateDaemon(paths);
  if (!holder || holder.pid !== status.pid) return undefined;
  // The mode is the service manager's fact, not the daemon's report: macOS never splits; on Linux an active worker
  // unit carrying this daemon's lock tag means owner/worker.
  const workerMode = process.platform === "linux" && await (await import("./manager-host-linux.js")).daemonRunsWorker(paths.lock);
  return { occurrence: { owner: { pid: holder.pid, birth: holder.start }, ...(status.workerOccurrence ? { worker: status.workerOccurrence } : {}) }, workerMode };
}

async function observeConvergence(paths: DaemonPaths, version: string, probe: GenerationWaitProbe, expectedSpaces?: readonly string[]): Promise<DaemonStatus | undefined> {
  const query = probe.query ?? queryDaemon;
  const bound = probe.timeoutMs ?? 120_000;
  const seconds = Math.round(bound / 1000);
  const waitLine = daemonWaitLine(version, seconds, !expectedSpaces);
  if (!probe.quiet) console.log(waitLine);
  const progress = convergenceProgress(version, bound);
  const remaining = progress.remaining;
  let waiting = "the recorded daemon has not answered";
  let nextBrokerProbe = 0;
  let restartRequested = false;
  let pinned: ServiceOccurrence | undefined;
  const required = new Set(expectedSpaces);
  const lifecycle = await probe.lifecycle?.(paths, remaining, progress.advance);
  try {
  for (;;) {
    const left = remaining();
    if (left <= 0) {
      const { note, remedy } = hostedRestartFailure(progress.stops());
      throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `no convergence progress for ${seconds}s while waiting for Cotal ${version} and its hosted Managers: ${waiting}${expectedSpaces === undefined ? "; connector reconciliation was not started by this update" : ""}${note}. ${remedy[0]!.toUpperCase()}${remedy.slice(1)}`, { remedy });
    }
    if (await lifecycle?.poll(left) === false) return;
    if (remaining() <= 0) continue;
    try {
      const reply = await query({ paths, timeoutMs: Math.min(20_000, Math.max(1, remaining())) });
      if (reply.ok) progress.daemon(reply.result);
      // A daemon that cannot complete status while it stops or starts its hosted Managers is still
      // restarting. Its reason is kept for the deadline, and the wait goes on.
      if (!reply.ok) {
        waiting = `the daemon could not answer status: ${reply.error.code} ${reply.error.message}`;
        if (!["MANAGER_UNAVAILABLE", "DEPENDENCY_UNAVAILABLE", "GENERATION_PENDING", "OPERATION_UNKNOWN"].includes(reply.error.code))
          throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", waiting, { remedy: reply.error.remedy });
      } else if (reply.result.version !== version) {
        const generation = reply.result.generation;
        if (generation?.installed === version && generation.waiting.startsWith("activation failed: ")) {
          throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `daemon worker ${version} ${generation.waiting}; Cotal ${reply.result.version} is still serving`);
        }
        waiting = `daemon PID ${reply.result.pid} still runs Cotal ${reply.result.version}${reply.result.generation ? ` (${reply.result.generation.waiting})` : ""}`;
        const evidence = reply.result.update?.restartEvidence;
        if (probe.restartPrepared && !restartRequested && evidence?.prepared && evidence.managers.every(row => row.fenced && row.seats === 0)) {
          // The updater already verified this installed entry. Do not wait for the old daemon
          // to repeat that check with its shorter watchdog. Its authenticated shutdown lets
          // the existing native unit restart it without a competing stop/start request.
          const budget = () => Math.max(1, remaining());
          const socket = await openVerified({ paths, timeoutMs: Math.min(5000, budget()) });
          try {
            const ready = await requestInstalledDaemon(socket, "daemon-stop", false, Math.min(20_000, budget()));
            if (ready.pid === reply.result.pid && ready.startedAt === reply.result.startedAt && ready.version === reply.result.version && remaining() > 0) {
              restartRequested = true;
              await requestInstalledDaemon(socket, "daemon-stop", true, Math.min(5000, budget()));
            }
          } finally { socket.destroy(); }
        }
      } else if (probe.retained) {
        // The fence: the lock holder before and after the read, and on Linux owner/worker the owner's id of the worker
        // that produced the reply. The first new occurrence is pinned; a later change refuses the step.
        const read = await (probe.occurrence ?? serviceOccurrence)(paths, reply.result);
        const fence = read ? retainedOccurrence(probe.retained.occurrence, pinned, read.occurrence, read.workerMode) : { state: "unknown" as const, reason: "the service occurrence could not be read" };
        if (fence.state === "changed") throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", fence.reason);
        if (fence.state === "pinned") pinned = fence.pin;
        const continuity = retainedContinuity(probe.retained, retainedObservations(reply.result, probe.retained, fence.state === "pinned"));
        if (continuity.state === "settled") return reply.result;
        if (continuity.state === "settled-local") {
          console.log(continuity.line);
          // A local-only settlement is only reached from the pinned occurrence; without one nothing is recorded.
          if (!pinned || !read) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "the service occurrence behind the local-only settlement was not pinned");
          probe.retainedLocal?.(continuity.line, { pin: pinned, workerMode: read.workerMode, workerVersion: reply.result.version });
          return reply.result;
        }
        waiting = continuity.reason;
      } else {
        const managers = reply.result.managers ?? [];
        if (!expectedSpaces) for (const manager of managers) {
          if (manager.pid !== undefined || manager.hostingIntent === true || existsSync(daemonManagerIntentFile(manager.space, homeCotalDir()))) required.add(manager.space);
        }
        const spaces = [...required];
        const hosted = spaces.map(space => managers.find(manager => manager.space === space));
        for (const manager of hosted) {
          if (manager?.state === "refused") throw new CommandFailure("refused", "LIFECYCLE_BLOCKED",
            `hosted Manager ${manager.space}: ${manager.lastRefusal ?? manager.reason ?? "startup refused"}`, { remedy: manager.next });
        }
        for (const [index, space] of spaces.entries()) {
          const restart = progress.manager(space, hosted[index], false);
          if (restart !== undefined && probe.reportConnection !== false) console.log(hostedRestartLine(space, restart));
        }
        const parentConfirmsBroker = probe.parentConfirmsBroker === true;
        const canProbe = parentConfirmsBroker || Date.now() >= nextBrokerProbe;
        const settled = await Promise.all(hosted.map(manager => manager ? managerContinuitySettled(manager, canProbe ? Date.now() + remaining() : 0, parentConfirmsBroker) : false));
        for (const [index, space] of spaces.entries()) progress.manager(space, hosted[index], settled[index]!);
        if (settled.every(Boolean)) {
          if (probe.reportConnection !== false) reportDisconnectedManagers(hosted.filter(manager => manager !== undefined));
          return reply.result;
        }
        if (canProbe && hosted.some((manager, index) => manager && !settled[index] && needsBrokerConfirmation(manager))) nextBrokerProbe = Date.now() + BROKER_PROBE_MS;
        waiting = spaces.flatMap((space, index) => {
          if (settled[index]) return [];
          const manager = hosted[index], detail = manager?.startup?.lastLine ?? manager?.reason;
          return [`hosted Manager ${space}: ${manager?.state ?? "not observed"}${detail ? ` (${detail})` : ""}`];
        }).join("; ");
      }
    } catch (error) {
      // Authentication and ownership failures are refusals, not evidence of a restarting service.
      if (error instanceof EndpointRefusal) {
        if (error.code !== "NOT_RUNNING" && error.code !== "PEER_NOT_LOCK_OWNER") throw error;
      } else if (!isDaemonStatusInterrupted(error)) throw error;
      // Retain the last generation/Manager observation so an endpoint gap does not erase it.
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(250, remaining())));
  }
  } catch (error) {
    if (probe.quiet) console.log(waitLine);
    throw error;
  } finally { lifecycle?.close(); }
}
