import { rejectionText, SpawnRefused, type LaunchOpts, type LaunchSpec, type RuntimeReference } from "@cotal-ai/core";
import { endedAtShownOnce } from "@cotal-ai/seat";
import { removeRetainedControlRecord } from "./control-custody.js";
import type { ExecutionConnector } from "./execution-connector.js";
import type { Manager } from "./manager.js";
import type { ManagerConfig } from "./manager-config.js";
import { withTimeout } from "./manager-timeout.js";
import type { AgentHandle, ExecutionRuntime } from "./runtime/index.js";
import type { SeatLaunchDeps } from "./seat-launch.js";
import type { ManagedAgent } from "./seat-types.js";

type Readiness = Awaited<ReturnType<Manager["awaitReadiness"]>>;

/** What a seat's process is built from, for its first start and for a second one. */
export interface ProcessStartInput {
  runtime: ExecutionRuntime;
  connector: ExecutionConnector;
  name: string;
  agent: string;
  cwd: string;
  localLaunch: boolean;
  once: boolean;
  launchOpts: LaunchOpts;
  env: Record<string, string>;
  /** Runs when the launch is built and its process has not started. */
  built: () => void;
  /** False for a launch whose first start uses something up. */
  repeatable: boolean;
  /** Write the control record a later Manager adopts the seat by. */
  retainControl: (managed: ManagedAgent, control: LaunchSpec["control"]) => void;
}

/** Starts one seat's process on this machine, and once more when the first start ended at a screen its
 *  harness shows once. The agent keeps its identity, which its caller already has; the second process
 *  and every file of its launch are new. */
export class ProcessStart {
  private blockers: LaunchSpec["confirmBlockers"];
  private again: boolean;

  constructor(private readonly config: Pick<ManagerConfig, "workspaceRoot" | "space">, private readonly deps: SeatLaunchDeps, private readonly input: ProcessStartInput) {
    this.again = input.repeatable && input.runtime.kind === "pty";
  }

  /** Whether an end at such a screen starts the seat once more. Never true for the second start. */
  get repeats(): boolean { return this.again; }

  /** Build the launch and start its process. */
  async run(reserved: RuntimeReference | undefined): Promise<{ spec: LaunchSpec; handle: AgentHandle }> {
    const { connector, runtime, name, cwd, localLaunch, agent, once } = this.input;
    const spec = await connector.buildLaunch(this.input.launchOpts);
    this.input.built();
    spec.env = { ...spec.env, ...this.input.env };
    this.blockers = spec.confirmBlockers;
    this.again &&= spec.confirmBlockers?.some((blocker) => blocker.shownOnce) === true;
    const handle = await this.deps.seatCustody().spawnCustodied(runtime, name, spec, cwd, reserved, localLaunch, agent, once, this.again);
    return { spec, handle };
  }

  /** Wait until the placed seat is ready. A second start runs here, within the readiness window of the
   *  first, so its caller gets one answer. */
  async awaitReadiness(managed: ManagedAgent, launchedAt: number, readinessTimeoutMs: number, opts: Pick<NonNullable<Parameters<Manager["awaitReadiness"]>[2]>, "operator" | "appCopy">): Promise<Readiness> {
    if (!this.again) return this.deps.awaitReadiness(managed, readinessTimeoutMs, opts);
    const repeats = (): boolean => endedAtShownOnce(managed.handle.exitInfo?.()?.diagnostic, this.blockers);
    let joinedAfter: number | undefined;
    try {
      const first = await this.deps.awaitReadiness(managed, readinessTimeoutMs, { ...opts, repeats });
      // A seat can join while its startup screens are still read. A custodian doesn't report how that ended.
      if (first.ok && managed.handle.startupOutcome && await this.deps.awaitStartupOutcome(managed, launchedAt, readinessTimeoutMs) === "failed")
        await withTimeout(managed.handle.waitForExit!(), 10_000, "seat exit was not confirmed within 10000ms").catch(() => {});
      if (first.ok ? managed.terminalizing || !repeats() : !first.again) return first;
      const wanted = this.deps.managedPrincipal(managed);
      joinedAfter = this.deps.ep().getRoster().filter((p) => p.card.id === wanted && p.lifecycleUid === managed.lifecycleUid).reduce((max, p) => Math.max(max, p.ts + 1), 0);
      console.error(`! ${managed.name}: stopped at a question its harness shows once; starting it again`);
      const failed = await this.startAgain(managed);
      if (failed) return failed;
    } finally {
      if (managed.once) this.deps.watchOnceExit(managed);
    }
    return this.deps.awaitReadiness(managed, Math.max(1, launchedAt + readinessTimeoutMs - Date.now()), { ...opts, ...(joinedAfter ? { joinedAfter } : {}) });
  }

  private async startAgain(managed: ManagedAgent): Promise<Readiness | undefined> {
    const stopped = (): boolean => managed.terminalizing === true || this.deps.leaseStopping();
    const deliberate = { ok: false as const, deliberate: true, detail: `${managed.name} was stopped before it reported ready` };
    const question = managed.handle.exitInfo?.()?.diagnostic;
    const custody = this.deps.seatCustody();
    let reserved: RuntimeReference | undefined, next: AgentHandle | undefined;
    this.again = false;
    try {
      await withTimeout(managed.handle.waitForExit!(), 10_000, "its first process was not proved ended within 10000ms");
      reserved = await custody.reserveCustody(this.input.runtime);
      if (reserved) await custody.recordSlotCustody(managed, reserved);
      if (stopped()) return deliberate;
      const { spec, handle } = await this.run(reserved);
      next = handle;
      if (stopped()) {
        next.stop({ graceful: false });
        return deliberate;
      }
      removeRetainedControlRecord(this.config.workspaceRoot, this.config.space, managed.name, managed.lifecycleUid);
      this.input.retainControl(managed, spec.control);
      managed.handle = next;
      managed.control = spec.control;
      if (managed.restart) managed.restart.sessionStatePath = spec.sessionStatePath;
      return undefined;
    } catch (error) {
      next?.stop({ graceful: false });
      if (reserved && !(error instanceof SpawnRefused))
        await custody.reapOrphanSeat({ name: managed.name, runtime: reserved }).catch((e: unknown) => console.error(`! ${managed.name}: ${rejectionText(e)}`));
      this.deps.onAgentExit(managed);
      return { ok: false, detail: `${managed.name}: ${question} Cotal could not start it again by itself: ${rejectionText(error)}` };
    }
  }
}
