import * as pty from "@lydell/node-pty";
import Headless from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { SpawnRefused, type AgentHandle, type AttachSession, type LaunchSpec, type Runtime, type RuntimeReference } from "@cotal-ai/core";
import {
  ConnectorDiagnosticReader,
  DEFAULT_COLS,
  DEFAULT_ROWS,
  EndingNote,
  GRACE_MS,
  SCROLLBACK_ROWS,
  StartupConfirmGate,
  unsupportedTransport,
  preferSeatForOomKill,
} from "@cotal-ai/seat";
import { markProcessBound, runEnding, stopSeatRun, type EndingLaunch } from "../seat-ending.js";
import { preparePtyLaunch } from "./windows-launch.js";
import { WindowsSeatStop } from "./windows-stop.js";
import { LinuxSeatStop, type RecordedStopHandle } from "./linux-stop.js";
import { spawnHeadless } from "./headless.js";
import { withOriginalGroup } from "./stopped-processes.js";
import { PtyWorkScopes, workLaunchReady, type PreparedPtyWork, type WorkLaunchHandle } from "./work-scope.js";
import { startDarwinTerminal } from "./darwin-terminal.js";
import { setTimeout as delay } from "node:timers/promises";

type Terminal = Pick<pty.IPty, "pid" | "write" | "resize" | "kill" | "onData" | "onExit">;

function recordTerminal(work: PreparedPtyWork, proc: Terminal, spec: EndingLaunch): void {
  try { work.record(proc.pid); }
  catch (error) {
    EndingNote.requested(spec[runEnding], "failed-placement");
    // ConPTY takes no signal name.
    try { proc.kill(process.platform === "win32" ? undefined : "SIGKILL"); } catch { /* launcher already exited */ }
    throw error;
  }
}

async function recordWindowsTerminal(work: PreparedPtyWork, proc: Terminal, spec: EndingLaunch): Promise<void> {
  // ConPTY publishes the launcher's PID asynchronously.
  const until = performance.now() + 5_000;
  while (!(proc.pid > 0) && performance.now() < until) await delay(10);
  recordTerminal(work, proc, spec);
}

function startTerminal(spec: EndingLaunch, cwd: string, workScopes: PtyWorkScopes): {
  proc: Terminal; confirmGate: StartupConfirmGate | undefined; work?: PreparedPtyWork; ready?: Promise<void>;
} {
  if (workScopes.terminal === "slave") {
    const confirmGate = prepareConfirmation(spec);
    return { ...startDarwinTerminal((terminal) => workScopes.prepare(spec, cwd, terminal)!, () => {
      EndingNote.requested(spec[runEnding], "failed-placement");
    }), confirmGate };
  }
  // POSIX resolves the bare command through the launch environment. On Windows, resolve the file
  // and adapt command scripts before starting the terminal.
  let direct: ReturnType<typeof preparePtyLaunch> | undefined;
  try {
    if (workScopes.terminal !== "conpty") direct = preparePtyLaunch(spec.command, spec.args, spec.env ?? {});
  } catch {
    // The Windows command-line builder's diagnostic can quote the launch arguments.
    throw new SpawnRefused("could not resolve or prepare the terminal command");
  }
  const confirmGate = prepareConfirmation(spec);
  const work = workScopes.prepare(spec, cwd);
  const launch = work ?? direct!;
  const proc = pty.spawn(launch.command, launch.args, {
    name: "xterm-256color",
    cols: DEFAULT_COLS,
    rows: DEFAULT_ROWS,
    cwd: work?.cwd ?? cwd,
    // The bundled ConPTY releases its console host when the last attached process exits.
    ...(process.platform === "win32" ? { useConptyDll: true } : {}),
    // Only the launch environment reaches the child. Inheriting the Manager's environment would
    // pass unrelated credentials to it.
    env: work?.env ?? spec.env ?? {},
  });
  if (work && workScopes.terminal === "conpty") return { proc, confirmGate, work, ready: recordWindowsTerminal(work, proc, spec) };
  if (work) recordTerminal(work, proc, spec);
  return { proc, confirmGate, work };
}

/**
 * In-process node-pty ownership. The worker is the child's parent, so killing
 * the worker kills the seat. `createRuntime("pty")` spawns here on every
 * platform; on Linux its subclass still adopts seats an earlier custodial
 * manager launched. This class's own `adopt` throws.
 */
export class LegacyPtyRuntime implements Runtime {
  readonly kind = "pty" as const;
  readonly streamsTerminal = true;
  readonly reportsStartupOutcome = true;
  readonly sleepPolicy = "stop" as const;

  constructor(env: NodeJS.ProcessEnv = process.env, readonly workScopes = new PtyWorkScopes(env)) {}

  get workScope() { return this.workScopes.support; }
  closeWorkScope(reference: RuntimeReference): Promise<void> { return this.workScopes.close(reference); }

  spawn(name: string, spec: EndingLaunch, cwd: string): AgentHandle {
    if (spec.headless) return spawnHeadless(name, spec, cwd, this.workScopes);
    const { proc, confirmGate, work, ready } = startTerminal(spec, cwd, this.workScopes);
    void ready?.catch(() => {});
    applyOomPreference(proc.pid);

    const dataSubs = new Set<(c: Buffer) => void>();
    const exitSubs = new Set<() => void>();
    const closeWork = work && this.workScopes.closesOnStop ? () => this.workScopes.close(work.reference) : undefined;
    const seatStop = process.platform === "win32" && !closeWork ? new WindowsSeatStop(() => proc.pid) : process.platform === "linux" ? new LinuxSeatStop(() => proc.pid) : undefined;
    let stopRequested = false;
    /** The latest stop. A failed one stays, so that a later wait ends with its reason. */
    let stopProof: Promise<void> | undefined;
    let stopActive = false;
    let stopVerified = false;
    const rawExitSubs = new Set<() => void>();
    const rawExit = (): Promise<void> => alive
      ? new Promise<void>((resolve) => {
          const done = (): void => { rawExitSubs.delete(done); resolve(); };
          rawExitSubs.add(done);
          if (!alive) done();
        })
      : Promise.resolve();
    const exitWaiters = new Set<{ resolve: () => void; reject: (err: unknown) => void }>();
    const fireExitSubs = (): void => {
      for (const fn of [...exitSubs]) {
        exitSubs.delete(fn);
        fn();
      }
    };
    const verifyStop = (next: Promise<void>): void => {
      if (stopProof === next) return;
      stopProof = next;
      stopActive = true;
      void next.then(() => {
        if (stopVerified) return;
        stopVerified = true;
        seatStop?.close();
        for (const w of exitWaiters) w.resolve();
        exitWaiters.clear();
        fireExitSubs();
      }, (error) => {
        if (stopProof !== next) return;
        stopActive = false;
        for (const w of exitWaiters) w.reject(error);
        exitWaiters.clear();
      });
    };
    // Mirror the child's PTY into a headless terminal, so on attach we hand the new client a
    // reconstructed screen image — the alternate-screen buffer of a full-screen TUI, or the
    // scrollback of an inline one — instead of a raw byte replay. A raw replay can't rebuild an
    // alt-screen, which left a late or concurrent attach staring at a partial screen (see `backlog`).
    const term = new Headless.Terminal({
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      scrollback: SCROLLBACK_ROWS,
      allowProposedApi: true, // the serialize addon reads buffer internals via proposed API
    });
    const serializer = new SerializeAddon();
    term.loadAddon(serializer);
    let alive = true;
    let cols = DEFAULT_COLS;
    let rows = DEFAULT_ROWS;
    // node-pty hands us the child's exit code and killing signal exactly once, and this runtime
    // used to drop them on the floor — leaving the manager unable to say why any seat had died.
    // Retained here so `exitInfo` can answer after the fact; stays undefined while the child lives,
    // because "not exited yet" and "exited cleanly" must never read the same.
    let exit: { code?: number; signal?: number; diagnostic?: string } | undefined;
    // Why the child ended, as far as its output and this runtime can say, carried on `exit` so the
    // reap line and a launch failure can name it.
    const diagnostic = new ConnectorDiagnosticReader();

    proc.onData((d) => {
      seatStop?.capture();
      term.write(d); // mirror into the screen model for attach-time reconstruction
      diagnostic.push(d);
      const b = Buffer.from(d, "utf8");
      for (const fn of dataSubs) fn(b);
      if (confirmGate?.push(d)) proc.write("\r");
    });
    proc.onExit(({ exitCode, signal }) => {
      alive = false;
      seatStop?.onProcessExit();
      // `signal` is absent on an ordinary exit and 0 is a real exit code, so both are recorded as
      // present-or-absent rather than coalesced into one number.
      const last = diagnostic.read();
      exit = { code: exitCode, ...(signal === undefined ? {} : { signal }), ...(last ? { diagnostic: last } : {}) };
      confirmGate?.disarm();
      for (const fn of rawExitSubs) fn();
      if (!stopRequested) {
        seatStop?.close();
        for (const w of [...exitWaiters]) {
          exitWaiters.delete(w);
          w.resolve();
        }
        fireExitSubs();
      }
    });

    const handle: RecordedStopHandle & WorkLaunchHandle = {
      name,
      kind: "pty",
      ...(work ? { workReference: work.reference } : {}),
      ...(ready ? { [workLaunchReady]: ready } : {}),
      // Read when asked: node-pty's ConPTY backend creates the child after `spawn` returns and
      // reports pid 0 until then, so a copy taken here named no process. Absent until it exists.
      get pid() {
        return proc.pid > 0 ? proc.pid : undefined;
      },
      status: () => (alive || (stopRequested && !stopVerified) ? "running" : "exited"),
      exitInfo: () => exit,
      unendedRecorded: () => (seatStop instanceof LinuxSeatStop ? seatStop.recordedStillRunning() : undefined),
      startupOutcome: () => confirmGate?.outcome ?? "pending",
      stop: (opts) => {
        if (closeWork) {
          if (stopVerified || stopActive) return;
          stopRequested = true;
          verifyStop((async () => {
            if (opts?.graceful !== false && alive) {
              if (this.workScopes.terminal === "slave") proc.write("\x03");
              await Promise.race([rawExit(), delay(GRACE_MS)]);
            }
            await closeWork();
            await rawExit();
          })());
          return;
        }
        if (seatStop) {
          const recordedRemain = !alive && seatStop instanceof LinuxSeatStop && seatStop.recordedStillRunning().length > 0;
          if (stopVerified || (!alive && !stopRequested && !recordedRemain)) {
            seatStop.close();
            return;
          }
          stopRequested = true;
          verifyStop(seatStop.stop(opts?.graceful === false ? 0 : GRACE_MS, 9_000, rawExit));
          return;
        }
        if (!alive) return;
        if (opts?.graceful === false) {
          proc.kill("SIGKILL");
          return;
        }
        // Graceful: SIGTERM lets the session run its exit handlers (incl. leaving the
        // mesh); escalate to SIGKILL if it's still up after a grace window.
        proc.kill("SIGTERM");
        setTimeout(() => alive && proc.kill("SIGKILL"), GRACE_MS);
      },
      waitForExit: () => {
        if (!seatStop && !closeWork) return rawExit();
        if (stopVerified || (!alive && !stopRequested)) return Promise.resolve();
        if (stopProof) return stopProof;
        return new Promise<void>((resolve, reject) => {
          exitWaiters.add({ resolve, reject });
        });
      },
      interrupt: () => {
        if (alive) proc.write("\x03");
      },
      // Type into the child without standing up an attach session. Guarded on `alive` exactly as
      // `interrupt` and the session's own `write` are: node-pty throws on a dead handle, and the
      // manager has already refused a non-running agent before it gets here, so this guard covers
      // only the narrow race where the child exits between that check and this call.
      write: async (data) => {
        if (!alive) throw new Error(`seat ${name} is not running; the PTY rejected the write`);
        proc.write(data);
        return Buffer.byteLength(data, "utf8");
      },
      attach: (): AttachSession => ({
        get cols() {
          return cols;
        },
        get rows() {
          return rows;
        },
        backlog: () =>
          // Serialize the mirrored screen into bytes that repaint it exactly — the alt-screen buffer
          // (and modes) of a full-screen TUI, or the scrollback of an inline one. The empty write
          // drains the parser first (xterm writes are FIFO), so the snapshot reflects every byte the
          // child has emitted so far, not a state that lags behind in-flight output.
          new Promise<Buffer>((resolve) =>
            term.write("", () => resolve(Buffer.from(serializer.serialize(), "utf8"))),
          ),
        onData: (fn) => {
          dataSubs.add(fn);
          return () => dataSubs.delete(fn);
        },
        onExit: (fn) => {
          // Already exited (a session attaching over a just-dead pty): fire on the next tick so the
          // bridge surfaces a `process-exit` end frame instead of a silent zombie. proc.onExit fired
          // ONCE before this listener existed, so a late subscriber would otherwise never hear it
          // (waitForExit carries the same already-dead guard).
          if (!alive && (!stopRequested || stopVerified)) { queueMicrotask(fn); return () => {}; }
          exitSubs.add(fn);
          return () => exitSubs.delete(fn);
        },
        write: (data) => {
          if (alive) proc.write(data);
        },
        resize: (c, r) => {
          // node-pty REJECTS a non-positive dimension (throws), and a console fitting BEFORE its pane
          // is laid out can send a 0. Guard BOTH the mirror and the pty resize so a degenerate geometry
          // is a safe no-op — never a throw that would propagate into and wedge the serving frame
          // handler (the live-e2e "zombie session" class).
          if (c <= 0 || r <= 0) return;
          cols = c;
          rows = r;
          term.resize(c, r); // keep the mirror in step so snapshots reconstruct at size
          if (alive) proc.resize(c, r);
        },
      }),
    };
    confirmGate?.arm(diagnostic, {
      report: (message) => {
        const line = `\r\n${message}\r\n`;
        term.write(line);
        const b = Buffer.from(line, "utf8");
        for (const fn of dataSubs) fn(b);
      },
      stop: () => {
        stopSeatRun(handle, EndingNote.requested(spec[runEnding], "startup-confirmation"), true);
      },
    }, {
      read: () => alive ? Array.from({ length: term.rows }, (_, row) => term.buffer.active.getLine(term.buffer.active.baseY + row)?.translateToString(true) ?? "").join("\n") : undefined,
      key: (key) => proc.write(key === "Down" ? "\x1b[B" : "\r"),
    });
    markProcessBound(handle);
    // A Mac's relay leads no process group. Its work is in the launch's own container.
    return this.workScopes.terminal === "slave" ? handle : withOriginalGroup(handle, proc.pid);
  }

  adopt(_reference: RuntimeReference): AgentHandle {
    throw unsupportedTransport();
  }
}

/** Prepare the confirmation gate before any process starts, so an invalid prompt refuses launch. */
function prepareConfirmation(spec: LaunchSpec): StartupConfirmGate | undefined {
  try {
    if ((spec.confirmBefore?.length || spec.confirmReady?.length || spec.confirmBlockers?.length) && spec.confirm === undefined) throw new Error("startup choices require a final confirmation prompt");
    return spec.confirm === undefined ? undefined : new StartupConfirmGate(spec.confirm, spec.confirmBefore, spec.confirmReady, spec.confirmBlockers, spec.confirmNotice);
  } catch (err) {
    throw new SpawnRefused((err as Error).message);
  }
}

function applyOomPreference(pid: number): void {
  const oomPref = preferSeatForOomKill(pid);
  if (!oomPref.applied) console.error(`oom preference not applied to child ${pid}: ${oomPref.reason}`);
}

/** @deprecated Use LegacyPtyRuntime. Kept so existing isolated fixtures keep compiling. */
export { LegacyPtyRuntime as PtyRuntime };
