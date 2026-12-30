import type { ChildProcess } from "node:child_process";
import { CommandFailure, commandFailureReport, isCommandFailure, renderReport, type Presentation } from "@cotal-ai/workspace";
import { serviceDefinitionStore, type ServiceDefinitionSnapshot } from "../lib/service-definitions.js";
import { serviceInstanceStore, type ServiceInstanceSnapshot } from "../lib/service-instances.js";
import { prepareNativeServiceStop, retainedStopRequest, stopProcessService, type ForegroundStart } from "../lib/service-process.js";
import { recordTelemetryError } from "../telemetry.js";

type Signal = "SIGINT" | "SIGTERM";

/** How long a native child that is still coming up has to exit on its SIGTERM, as its own stop has. */
const STARTING_CHILD_STOP_MS = 45_000;

interface ForegroundSignals extends ForegroundStart {
  /** Act on each signal from here on, and at once on one that arrived during the start. */
  handle(act: () => void): void;
  release(): void;
}

/** The signals a foreground start receives. Before the launch they end the command as usual, since
 *  there is no process yet. From the launch on they are kept until its supervision can act on them. */
export function foregroundSignals(): ForegroundSignals {
  let received: Signal | undefined, act: (() => void) | undefined;
  const on = (signal: Signal) => { received = signal; act?.(); };
  const interrupt = () => on("SIGINT"), terminate = () => on("SIGTERM");
  return {
    launching: () => { process.on("SIGINT", interrupt); process.on("SIGTERM", terminate); },
    received: () => received,
    handle: (next) => { act = next; if (received) next(); },
    release: () => { process.off("SIGINT", interrupt); process.off("SIGTERM", terminate); },
  };
}

function foregroundServiceSignalExit(signal: Signal): number {
  recordTelemetryError(`foreground service received ${signal}`);
  return signal === "SIGINT" ? 130 : 143;
}

interface ForegroundProcess {
  readonly instance: ServiceInstanceSnapshot;
  readonly child: ChildProcess;
  readonly exit: { readonly done: Promise<void>; observed(): boolean; result(): { code: number | null; signal: NodeJS.Signals | null } };
}

/** Keep a foreground service's command until its process has exited, stop the process on a signal,
 *  and record how it ended. */
export async function superviseForegroundService(definition: ServiceDefinitionSnapshot, started: ForegroundProcess, signals: ForegroundSignals, presentation: Presentation): Promise<void> {
  const space = definition.record.value.space, startedValue = started.instance.record.value;
  const report = (failure: CommandFailure) => process.stderr.write(`${renderReport(commandFailureReport(failure), presentation === "plain" ? "plain" : "rich", process.stderr)}\n`);
  let finishShutdown!: () => void;
  const shutdownDone = new Promise<void>((resolve) => { finishShutdown = resolve; });
  let shutdown: Promise<void> | undefined;
  signals.handle(() => {
    shutdown ??= (async () => {
      try {
        const current = serviceInstanceStore(space).read(started.instance.name);
        if (!current || current.record.value.launchRequestId !== startedValue.launchRequestId) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the foreground incarnation changed; its successor was not signalled");
        if (startedValue.state === "starting" && startedValue.nativeStopRequired) {
          // A native child answers a stop request only once it is up. Before that a plain SIGTERM is
          // its stop, with the same sparing default.
          started.child.kill("SIGTERM");
          let limit: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([started.exit.done, new Promise<void>((resolve) => { limit = setTimeout(resolve, STARTING_CHILD_STOP_MS); })]);
          clearTimeout(limit);
          if (!started.exit.observed()) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `the process that was still coming up (pid ${started.child.pid}) got a SIGTERM and has not exited; its record was retained`);
          return;
        }
        // A native adapter stops only through its request-bound handoff with the sparing default. The
        // signal this terminal-bound process received is the confirmation, as for a foreground stack.
        await stopProcessService(definition, current, undefined, { plan: await prepareNativeServiceStop(definition, current), withAgents: false });
      } catch (error) {
        // A signal sent to the whole process group also reaches the child, which stops itself. A stop
        // that raced that exit has nothing left to report: the exit below records how it ended.
        if (started.exit.observed()) return;
        report(isCommandFailure(error) ? error : new CommandFailure("unknown", "OPERATION_UNKNOWN", "foreground shutdown did not confirm the owned process exit; its record was retained"));
      } finally { finishShutdown(); }
    })();
  });
  try {
    await Promise.race([started.exit.done, shutdownDone]);
    if (shutdown) await shutdown;
    const signal = signals.received();
    if (signal && !started.exit.observed()) { process.exitCode = foregroundServiceSignalExit(signal); return; }
    const exit = started.exit.result();
    // Wait for a concurrent stop to record its receipt before adding the child's exit status.
    const hold = serviceDefinitionStore(space).pin(definition);
    try {
      const instances = serviceInstanceStore(space), current = instances.read(started.instance.name);
      const value = current?.record.value;
      // A stop still unsettled after releasing the hold keeps its record. A native child that exited
      // with no native stop receipt, such as a crash or a stop it began on its own signal, is settled
      // as a background child's exit is: `failed`, which the next start relaunches. A `stopped`
      // record without that receipt is one no start, stop or remove accepts.
      if (current && value && value.launchRequestId === startedValue.launchRequestId && value.process?.pid === startedValue.process?.pid && value.process?.token === startedValue.process?.token && value.state !== "stopping" && !retainedStopRequest(value)) instances.commit(current.name, current, { ...value, state: value.nativeStopRequired && !value.nativeStop ? "failed" : "stopped", readiness: "not-checked", adapterReadiness: undefined, exit, updatedAt: new Date().toISOString() });
    } finally { hold.release(); }
    process.exitCode = signal ? foregroundServiceSignalExit(signal) : exit.code === 0 ? 0 : 5;
  } catch (error) {
    if (isCommandFailure(error)) report(error);
    throw error;
  } finally { signals.release(); }
}
