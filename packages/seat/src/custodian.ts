import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname } from "node:path";
import * as pty from "@lydell/node-pty";
import Headless from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { discardSeatArtifacts } from "./artifacts.js";
import { ControllerFence, assignmentOf } from "./controller-fence.js";
import { correctEndedNote, EndingNote, readRunEnding, type RunEnding, type RunEndingTarget } from "./ending-file.js";
import { hostShutdownObserved } from "./host-shutdown.js";
import { SeatHold, holdLifecycleOf, holdPath } from "./hold.js";
import { peerCredentials } from "./peercred.js";
import { preferSeatForOomKill } from "./oom.js";
import { keepPtyRest } from "./pty-rest.js";
import { awaitGroupEnd } from "./reap.js";
import {
  DEFAULT_COLS,
  DEFAULT_ROWS,
  FrameReader,
  GRACE_MS,
  MAX_FRAME_SIZE,
  PROTOCOL_VERSION,
  SCROLLBACK_ROWS,
  UNATTENDED_MS as UNATTENDED_DEFAULT_MS,
  encodeFrame,
  type ClientRequest,
  type SeatExit,
  type ServerMessage,
} from "./protocol.js";
import { ConnectorDiagnosticReader } from "./diagnostic.js";
import { RECORD_VERSION, appendPrivate, bootToken, exitPath, processStartToken, processStatFields, statRuns, writePrivate, writeRecord, type SeatRecord } from "./record.js";
import { StartupConfirmGate } from "./startup-confirm.js";
import { prepareWorkScope, type WorkScopeRunner } from "./work-scope.js";

export interface CustodianLaunch {
  id: string;
  name: string;
  command: string;
  args: string[] | string;
  env: Record<string, string>;
  cwd: string;
  socket: string;
  token: string;
  recordPath: string;
  logPath?: string;
  confirm?: string;
  confirmBefore?: readonly import("./startup-confirm.js").StartupReply[];
  confirmReady?: readonly string[];
  confirmBlockers?: readonly import("./startup-confirm.js").StartupBlocker[];
  /** Who started this custodian: the launcher's run marker, carried so a census can attribute an
   *  orphan to its run without walking `/proc/*\/cwd` (#1648). */
  run?: string;
  /** How long to stay up with no authenticated controller before stopping the child and exiting.
   *  Resolved by the LAUNCHER, because the launcher scrubs the environment it hands this process
   *  (the child must not inherit the caller's), so an env override read here would never see one. */
  unattendedMs?: number;
  /** The launch's private temporary directories, copied onto the seat record. This custodian removes
   *  them once it sees its child exit, the one exit it observes directly. */
  artifacts?: string[];
  /** The launcher's temp dir, which every entry of `artifacts` must sit directly under. */
  artifactRoot?: string;
  /** The space and Manager instance this seat serves, both or neither (see `SeatAssignment`). */
  space?: string;
  managerInstanceId?: string;
  /** The seat's lifecycle, given only to a seat its holder's release holds for the next claim with
   *  no time bound (see `SeatHold`). Needs the assignment. */
  holdLifecycleUid?: string;
  workScope?: { runner: WorkScopeRunner; root: string };
  ending?: RunEndingTarget;
}

/** Remove `path`, which may already be gone. */
function removeIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

function send(sock: Socket, msg: ServerMessage): void {
  if (!sock.writable) return;
  sock.write(encodeFrame(msg));
}

function startTerminal(launch: CustodianLaunch): pty.IPty {
  const { workScope, args, command, env, cwd } = launch;
  let work: ReturnType<typeof prepareWorkScope> | undefined;
  if (workScope) {
    if (!Array.isArray(args)) throw new Error("an agent work scope requires an argument array");
    work = prepareWorkScope(workScope.runner, workScope.root, `work-${launch.id}`, { command, args, env }, true);
  }
  const proc = pty.spawn(work?.command ?? command, work?.args ?? args, {
    name: "xterm-256color",
    cols: DEFAULT_COLS,
    rows: DEFAULT_ROWS,
    cwd,
    env: work?.env ?? env,
  });
  try {
    work?.record(proc.pid);
  } catch (error) {
    EndingNote.requested(launch.ending, "failed-placement");
    try { proc.kill("SIGKILL"); } catch { /* launcher already exited */ }
    throw error;
  }
  return proc;
}

/** Only a readable note of this run that asks for a stop refuses a takeover, and then the program ends. A note that is
 *  missing, damaged or of another run says nothing about this one, and the next Manager has to be able to stop it. */
function authorizeRunningClaim(target: RunEndingTarget | undefined, stop: (ending: EndingNote) => void): void {
  if (!target) return;
  let ending: RunEnding;
  try { ending = readRunEnding(target.path); } catch { return; }
  if (ending.runId !== target.runId || ending.state === "running") return;
  if (ending.state === "requested") {
    stop(EndingNote.requested(target, "takeover-stop"));
    throw new Error("the seat has a recorded stop request");
  }
  correctEndedNote(target);
}

function recordObservedExit(target: RunEndingTarget | undefined): void {
  if (!target) return;
  const at = Date.now();
  EndingNote.unasked(target, hostShutdownObserved() ? "shutdown" : "unexplained", "custodian-observed-exit", at);
}

function custodianDiagnostics(launch: CustodianLaunch) {
  // Removes the launch's files, logging rather than throwing: a refused path must not take down the
  // custodian of a live seat.
  const discardArtifacts = (artifacts: readonly string[] | undefined): void => {
    try {
      discardSeatArtifacts(artifacts, launch.artifactRoot);
    } catch (e) {
      note(`${(e as Error).message}\n`);
    }
  };
  const note = (line: string): void => {
    try {
      if (launch.logPath) appendPrivate(launch.logPath, line);
      else process.stderr.write(line);
    } catch {
      /* the seat directory may already be gone */
    }
  };
  return { note, discardArtifacts };
}

export async function runCustodian(launch: CustodianLaunch): Promise<void> {
  if (process.platform !== "linux") {
    throw new Error(`custody transport unsupported on ${process.platform}`);
  }
  const assignment = assignmentOf(launch);
  const holdLifecycle = holdLifecycleOf(launch.holdLifecycleUid, assignment !== undefined);

  mkdirSync(dirname(launch.socket), { recursive: true, mode: 0o700 });
  removeIfPresent(launch.socket);

  const { note, discardArtifacts } = custodianDiagnostics(launch);
  let confirmGate: StartupConfirmGate | undefined;
  let proc: pty.IPty;
  try {
    // Built before the child exists, so a prompt that cannot match starts nothing.
    if ((launch.confirmBefore?.length || launch.confirmReady?.length || launch.confirmBlockers?.length) && launch.confirm === undefined) throw new Error("startup choices require a final confirmation prompt");
    confirmGate = launch.confirm === undefined ? undefined : new StartupConfirmGate(launch.confirm, launch.confirmBefore, launch.confirmReady, launch.confirmBlockers);
    proc = startTerminal(launch);
  } catch (e) {
    // The agent did not start, so it will not read the files.
    discardArtifacts(launch.artifacts);
    throw e;
  }
  const oomPref = preferSeatForOomKill(proc.pid);
  if (!oomPref.applied) note(`oom preference not applied to child ${proc.pid}: ${oomPref.reason}\n`);
  // Pin both start identities NOW, before the child can exit and be reaped: a successor that finds
  // these pids later must be able to tell this custodian and this child from an unrelated process
  // that inherited the pid. A zombie still reports its start token, a reaped pid does not: a child
  // whose exec failed can be gone already, and then the record carries no child identity, which a
  // reader takes as "exited before custody began" (its exit is observed below like any other).
  const custodianStart = processStartToken(process.pid);
  if (custodianStart === undefined) throw new Error(`cannot read the process start identity of custodian ${process.pid} from /proc`);
  const childStart = processStartToken(proc.pid);
  const bootId = bootToken();

  const term = new Headless.Terminal({
    cols: DEFAULT_COLS,
    rows: DEFAULT_ROWS,
    scrollback: SCROLLBACK_ROWS,
    allowProposedApi: true,
  });
  const serializer = new SerializeAddon();
  term.loadAddon(serializer);

  let alive = true;
  let ready = false;
  let settling = false;
  let seenClient = false;
  let cols = DEFAULT_COLS;
  let rows = DEFAULT_ROWS;
  let exit: SeatExit | undefined;
  let stopRequested = false;
  let stoppingChild = false;
  let groupStopped = false;
  const diagnostic = new ConnectorDiagnosticReader();
  const dataSubs = new Map<number, Set<Socket>>();
  const waiters = new Map<Socket, Set<number>>();
  const controllers = new Set<Socket>();
  const clients = new Set<Socket>();
  let nextSub = 1;
  let early = "";
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let handoffTimer: ReturnType<typeof setTimeout> | undefined;
  let unattendedTimer: ReturnType<typeof setTimeout> | undefined;
  let reap: ReturnType<typeof setInterval> | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  /** Wait for the first adopter when the child has already exited at listen. */
  const LAUNCH_HANDOFF_MS = 5_000;
  /** How long a child already gone from /proc may wait for node-pty to report how it ended. */
  const EXIT_STATUS_GRACE_MS = 1_000;
  const UNATTENDED_MS = launch.unattendedMs ?? UNATTENDED_DEFAULT_MS;

  const snapshot = (): Promise<string> =>
    new Promise((resolve) => term.write("", () => resolve(serializer.serialize())));

  const resolveWaiters = (): void => {
    for (const [sock, ids] of waiters) {
      for (const id of ids) send(sock, { id, ok: true, op: "wait-exit", exit });
    }
    waiters.clear();
  };

  const childGone = (): boolean => {
    const fields = processStatFields(proc.pid);
    return fields === undefined || !statRuns(fields);
  };

  /**
   * Mark a child that /proc shows gone as exited WITHOUT a status, but only once node-pty has had
   * time to report the status itself. node-pty reports an exit only when the pty closes, and when a
   * descendant still holds the pty open it forces that close 200 ms after reaping the child. The
   * exit event carries whatever is known when it is sent, so marking earlier sent no status.
   */
  let goneSince: number | undefined;
  const markGone = (): void => {
    if (!alive || !childGone()) return;
    goneSince ??= Date.now();
    if (Date.now() - goneSince >= EXIT_STATUS_GRACE_MS) markExited({});
  };

  const settleTerminal = (): void => {
    if (alive || settling || !ready) return;
    // Only an AUTHENTICATED peer holds this custodian open. A connected socket that never said
    // hello owns no session, no output subscription and no wait, so it is owed nothing by a settle,
    // and counting it kept a custodian whose child had already exited resident for nothing: one
    // unauthenticated dial (a probe, a half-open connect) pinned ~65 MB for the life of the host.
    // Every authed socket is added to `controllers` by the same `hello` that authenticates it and
    // removed by `drop`, so this is exactly "someone can still be told something".
    if (controllers.size > 0) return;
    if (!seenClient) return;
    settling = true;
    confirmGate?.disarm();
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = undefined;
    }
    if (handoffTimer) {
      clearTimeout(handoffTimer);
      handoffTimer = undefined;
    }
    if (unattendedTimer) {
      clearTimeout(unattendedTimer);
      unattendedTimer = undefined;
    }
    if (reap) {
      clearInterval(reap);
      reap = undefined;
    }
    try {
      term.dispose();
    } catch {
      /* already gone */
    }
    try {
      proc.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    server?.close();
    for (const sock of clients) {
      try {
        sock.destroy();
      } catch {
        /* already gone */
      }
    }
    clients.clear();
    controllers.clear();
    waiters.clear();
    dataSubs.clear();
    removeIfPresent(launch.socket);
    hold?.settle();
    // The custody record is retained on disk until verified reaping can consume it;
    // reapSeat proves kernel process identities and removes the record directory.
    process.exit(0);
  };

  /**
   * Bound the time this custodian runs with NOBODY authenticated to it. A manager that crashed, or a
   * suite that returned without reaping, leaves a live child and a custodian that will otherwise wait
   * forever for a controller that no longer exists (#1648).
   *
   * Armed whenever the controller set is empty and disarmed the moment one authenticates, so an
   * ordinary detach-and-re-adopt never trips it: the window restarts from the last disconnect, not
   * from launch. The child is stopped rather than left behind, because this custodian owns the only
   * reader of its PTY; the settle that follows its exit is the ordinary one.
   */
  const armUnattended = (): void => {
    if (settling || !ready || unattendedTimer || controllers.size > 0 || fence.held) return;
    unattendedTimer = setTimeout(() => {
      unattendedTimer = undefined;
      if (settling || controllers.size > 0) return;
      // An unattended custodian has nobody to tell, so record the reason where an operator reading
      // an empty seat directory can still find it.
      note(`${JSON.stringify({ unattended: true, afterMs: UNATTENDED_MS, childPid: proc.pid, custodianPid: process.pid, run: launch.run })}\n`);
      if (alive) {
        // `seenClient` gates the settle, and a custodian nobody ever adopted must still be able to
        // exit: without this the stop below kills the child and the settle refuses, which is the
        // orphan again with a dead child instead of a live one.
        seenClient = true;
        stopChild("graceful", EndingNote.requested(launch.ending, "keeper-unattended"));
        // The settle runs off the child's exit. If the child ignores SIGTERM, `stopChild`'s own
        // SIGKILL escalation takes it within GRACE_MS and `markExited` follows from that.
        return;
      }
      seenClient = true;
      settleTerminal();
    }, UNATTENDED_MS);
    unattendedTimer.unref();
  };

  const disarmUnattended = (): void => {
    if (!unattendedTimer) return;
    clearTimeout(unattendedTimer);
    unattendedTimer = undefined;
  };

  const armUnobservedHandoff = (): void => {
    if (alive || seenClient || settling || !ready || handoffTimer) return;
    handoffTimer = setTimeout(() => {
      handoffTimer = undefined;
      seenClient = true;
      settleTerminal();
    }, LAUNCH_HANDOFF_MS);
    handoffTimer.unref();
  };

  const markExited = (info?: { code?: number; signal?: number }): void => {
    if (!alive) {
      resolveWaiters();
      settleTerminal();
      armUnobservedHandoff();
      return;
    }
    // A reap refuses a dead leader whose group has members, so the exit of a stopped group is told once its helpers are
    // gone too. A custodian has one seat, and its program has ended, so nothing else waits meanwhile.
    if (groupStopped) awaitGroupEnd(proc.pid, GRACE_MS);
    alive = false;
    // A competing writer may have held the run lock when we sent the signal.
    // Never turn our own stop into evidence of an unrequested exit.
    if (stoppingChild) EndingNote.requested(launch.ending, "custodian-stop");
    else recordObservedExit(launch.ending);
    const last = diagnostic.read();
    exit = { ...(info ?? exit ?? {}), ...(last ? { diagnostic: last } : {}), ...(stopRequested ? { requested: true } : {}) };
    // Kept beside the custody record so a reap that runs after every controller is gone, even in a
    // successor manager, can still say how the child ended. Renamed into place, so a reader never
    // sees half a record.
    const exitFile = exitPath(launch.recordPath);
    try {
      writePrivate(`${exitFile}.tmp`, `${JSON.stringify(exit)}\n`);
      renameSync(`${exitFile}.tmp`, exitFile);
    } catch (e) {
      // A seat directory that is already gone has nobody left to read the record. Any other failure
      // loses the only account a later reap has, so it is said where an operator can find it, and
      // the reap reports the record missing or unreadable.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        try {
          unlinkSync(`${exitFile}.tmp`);
        } catch {
          /* never created */
        }
        note(`exit record not written: ${(e as Error).message}\n`);
      }
    }
    // The child is gone, so it has made every read it will make. Remove its files before anyone is
    // told of the exit, and drop the removed ones from the record so a later reap does not remove the
    // same names again. One that could not be removed stays listed, so the reap that proves this seat
    // gone tries it again. Losing a controller's connection is not this: only the child's exit is.
    if (record.artifacts) {
      discardArtifacts(record.artifacts);
      const left = record.artifacts.filter((dir) => existsSync(dir));
      if (left.length) record.artifacts = left;
      else {
        delete record.artifacts;
        delete record.artifactRoot;
      }
      if (ready) {
        try {
          const tmp = `${launch.recordPath}.tmp`;
          writeRecord(tmp, record);
          renameSync(tmp, launch.recordPath);
        } catch (e) {
          note(`${(e as Error).message}\n`);
        }
      }
    }
    confirmGate?.disarm();
    for (const sock of controllers) send(sock, { event: "exit", exit });
    resolveWaiters();
    settleTerminal();
    armUnobservedHandoff();
  };

  proc.onData((d) => {
    term.write(d);
    diagnostic.push(d);
    if (early.length < MAX_FRAME_SIZE) {
      early += early.length + d.length > MAX_FRAME_SIZE ? d.slice(0, MAX_FRAME_SIZE - early.length) : d;
    }
    const encoded = Buffer.from(d, "utf8").toString("base64");
    for (const [sub, socks] of dataSubs) {
      for (const sock of socks) send(sock, { event: "output", sub, data: encoded });
    }
    if (confirmGate?.push(d)) proc.write("\r");
  });
  keepPtyRest(proc, note);
  proc.onExit(({ exitCode, signal }) => {
    markExited({ code: exitCode, ...(signal === undefined ? {} : { signal }) });
  });
  reap = setInterval(() => {
    if (!alive) {
      if (reap) clearInterval(reap);
      reap = undefined;
      return;
    }
    markGone();
  }, 50);
  reap.unref();

  const stopChild = (mode: "graceful" | "hard", ending: EndingNote): void => {
    if (!alive) return;
    if (launch.ending && !ending.confirmed) note("the stop was not recorded before its signal\n");
    stoppingChild = true;
    if (mode === "hard") {
      // The child leads its process group, so its helpers end with it, as in a reap by reference.
      try { process.kill(-proc.pid, "SIGKILL"); groupStopped = true; } catch { proc.kill("SIGKILL"); }
      return;
    }
    proc.kill("SIGTERM");
    if (killTimer) clearTimeout(killTimer);
    killTimer = setTimeout(() => alive && proc.kill("SIGKILL"), GRACE_MS);
  };

  confirmGate?.arm(diagnostic, {
    report: (message) => {
      const line = `\r\n${message}\r\n`;
      term.write(line);
      const encoded = Buffer.from(line, "utf8").toString("base64");
      for (const [sub, socks] of dataSubs) {
        for (const sock of socks) send(sock, { event: "output", sub, data: encoded });
      }
      note(`${message}\n`);
    },
    stop: () => stopChild("graceful", EndingNote.requested(launch.ending, "startup-confirmation")),
  }, {
    read: () => alive ? Array.from({ length: term.rows }, (_, row) => term.buffer.active.getLine(term.buffer.active.baseY + row)?.translateToString(true) ?? "").join("\n") : undefined,
    key: (key) => proc.write(key === "Down" ? "\x1b[B" : "\r"),
  });

  const record: SeatRecord = {
    version: RECORD_VERSION,
    id: launch.id,
    name: launch.name,
    socket: launch.socket,
    token: launch.token,
    custodianPid: process.pid,
    childPid: proc.pid,
    custodianStart,
    ...(childStart === undefined ? {} : { childStart }),
    // Bind the pids to THIS boot: their start tokens are ticks since boot and the record outlives a
    // reboot on disk, so without this a survivor could match an innocent process on the next boot.
    ...(bootId === undefined ? {} : { bootId }),
    ...(launch.artifacts?.length ? { artifacts: launch.artifacts, artifactRoot: launch.artifactRoot } : {}),
    ...assignment,
    ...(holdLifecycle === undefined ? {} : { lifecycleUid: holdLifecycle }),
  };
  const hold = holdLifecycle && assignment ? new SeatHold(holdPath(launch.recordPath), holdLifecycle, assignment.managerInstanceId, note) : undefined;
  const fence = new ControllerFence(launch.id, launch.token, assignment, {
    clients, controllers, dataSubs, waiters, attended: disarmUnattended, unattended: armUnattended,
  }, hold);

  server = createServer((sock) => {
    const reader = new FrameReader();
    let authed = false;
    const owned = new Set<number>();
    clients.add(sock);
    const drop = (): void => {
      clients.delete(sock);
      controllers.delete(sock);
      for (const sub of owned) {
        const socks = dataSubs.get(sub);
        if (!socks) continue;
        socks.delete(sock);
        if (socks.size === 0) dataSubs.delete(sub);
      }
      owned.clear();
      waiters.delete(sock);
      settleTerminal();
      // A settle exits the process, so reaching here means this custodian is staying up. If that was
      // the last controller, it is now unattended and the bound starts from this disconnect.
      armUnattended();
    };
    sock.on("data", (chunk) => {
      let messages: unknown[];
      try {
        messages = reader.push(chunk);
      } catch {
        sock.destroy();
        return;
      }
      for (const raw of messages) {
        void handle(sock, raw, {
          authed: () => authed,
          setAuthed: (v) => {
            authed = v;
          },
          owned,
        }).catch((err) => {
          send(sock, { id: (raw as { id?: number }).id ?? 0, ok: false, error: (err as Error).message });
        });
      }
    });
    sock.on("close", drop);
    sock.on("error", drop);
  });

  function claimSeat(sock: Socket, req: Extract<ClientRequest, { op: "claim" }>): void {
    if (stoppingChild && alive) throw new Error("the seat is already stopping");
    if (alive) authorizeRunningClaim(launch.ending, (ending) => {
      stopRequested = true;
      stopChild("graceful", ending);
    });
    fence.claim(sock, req.gen);
  }

  async function handle(
    sock: Socket,
    raw: unknown,
    session: { authed: () => boolean; setAuthed: (v: boolean) => void; owned: Set<number> },
  ): Promise<void> {
    const req = raw as ClientRequest;
    if (typeof req !== "object" || req === null || typeof req.id !== "number" || typeof req.op !== "string") {
      send(sock, { id: 0, ok: false, error: "malformed request" });
      return;
    }
    try {
      const cred = peerCredentials(sock);
      const uid = process.getuid?.();
      if (uid === undefined || cred.uid !== uid) {
        send(sock, { id: req.id, ok: false, error: "peer uid mismatch" });
        sock.destroy();
        return;
      }
    } catch (e) {
      send(sock, { id: req.id, ok: false, error: (e as Error).message });
      sock.destroy();
      return;
    }
    const refusal = fence.admit(sock, req, session.authed());
    if (refusal) {
      send(sock, { id: req.id, ok: false, error: refusal });
      sock.destroy();
      return;
    }
    switch (req.op) {
      case "hello": {
        session.setAuthed(true);
        seenClient = true;
        // Join the controller set BEFORE anything below can settle. `markExited` runs the settle,
        // and a settle with no controller tears this socket down mid-`hello`, so the peer that just
        // authenticated would see "custodian socket closed" instead of its reply.
        controllers.add(sock);
        disarmUnattended();
        if (handoffTimer) {
          clearTimeout(handoffTimer);
          handoffTimer = undefined;
        }
        markGone();
        send(sock, {
          id: req.id,
          ok: true,
          op: "hello",
          name: launch.name,
          pid: proc.pid,
          cols,
          rows,
          status: alive ? "running" : "exited",
          ...(exit ? { exit } : {}),
          ...fence.greeted(sock, req),
        });
        if (!alive) send(sock, { event: "exit", ...(exit ? { exit } : {}) });
        return;
      }
      case "claim":
      case "release": {
        if (req.op === "claim") claimSeat(sock, req);
        else fence.release(sock);
        send(sock, req.op === "claim" ? { id: req.id, ok: true, op: "claim", gen: req.gen } : { id: req.id, ok: true, op: "release", gen: req.gen, held: fence.held });
        return;
      }
      case "snapshot": {
        const data = await snapshot();
        send(sock, { id: req.id, ok: true, op: "snapshot", data, cols, rows });
        return;
      }
      case "subscribe-output": {
        const sub = nextSub++;
        const socks = dataSubs.get(sub) ?? new Set<Socket>();
        socks.add(sock);
        dataSubs.set(sub, socks);
        session.owned.add(sub);
        send(sock, { id: req.id, ok: true, op: "subscribe-output", sub });
        if (early) send(sock, { event: "output", sub, data: Buffer.from(early, "utf8").toString("base64") });
        if (!alive) send(sock, { event: "exit", sub, ...(exit ? { exit } : {}) });
        return;
      }
      case "unsubscribe-output": {
        const socks = dataSubs.get(req.sub);
        if (socks) {
          socks.delete(sock);
          if (socks.size === 0) dataSubs.delete(req.sub);
        }
        session.owned.delete(req.sub);
        send(sock, { id: req.id, ok: true, op: "unsubscribe-output" });
        return;
      }
      case "write": {
        if (!alive) throw new Error(`seat ${launch.name} is not running; the PTY rejected the write`);
        proc.write(req.data);
        send(sock, { id: req.id, ok: true, op: "write", bytes: Buffer.byteLength(req.data, "utf8") });
        return;
      }
      case "resize": {
        if (req.cols > 0 && req.rows > 0) {
          cols = req.cols;
          rows = req.rows;
          term.resize(req.cols, req.rows);
          if (alive) proc.resize(req.cols, req.rows);
        }
        send(sock, { id: req.id, ok: true, op: "resize" });
        return;
      }
      case "interrupt": {
        if (alive) proc.write("\x03");
        send(sock, { id: req.id, ok: true, op: "interrupt" });
        return;
      }
      case "stop": {
        stopRequested ||= alive;
        stopChild(req.mode, EndingNote.requested(launch.ending, "custodian-stop"));
        send(sock, { id: req.id, ok: true, op: "stop" });
        return;
      }
      // The person's socket is ended with the answer, so the settle that follows the child's exit is not held open by it.
      case "stop-held": hold?.markStopped(); stopRequested ||= alive; stopChild("graceful", EndingNote.requested(launch.ending, "held-seat-stop")); send(sock, { id: req.id, ok: true, op: "stop-held" }); sock.end(); return;
      case "wait-exit": {
        markGone();
        if (!alive) {
          send(sock, { id: req.id, ok: true, op: "wait-exit", exit });
          return;
        }
        const ids = waiters.get(sock) ?? new Set<number>();
        ids.add(req.id);
        waiters.set(sock, ids);
        return;
      }
      case "health": {
        markGone();
        send(sock, {
          id: req.id,
          ok: true,
          op: "health",
          pid: proc.pid,
          status: alive ? "running" : "exited",
          protocol: PROTOCOL_VERSION,
        });
        return;
      }
      default: {
        const id = typeof (raw as { id?: unknown }).id === "number" ? (raw as { id: number }).id : 0;
        send(sock, { id, ok: false, error: "unknown op" });
      }
    }
  }

  const listening = server;
  if (!listening) throw new Error("custodian server missing");
  await new Promise<void>((resolve, reject) => {
    listening.once("error", reject);
    listening.listen(launch.socket, () => {
      // EVERY throw in here must reach `reject`. A callback is not on the promise's call stack, so an
      // exception raised inside it becomes an UNCAUGHT exception: it bypasses the `.catch` at the
      // bottom of this file that writes the log, and the process dies having explained nothing. The
      // launcher then reports only `custodian exited before ready: pid N gone`, which is what made a
      // silently-truncated socket path unattributable.
      try {
        // The bind can land on a DIFFERENT path than the one requested: libuv copies into a fixed
        // 108-byte `sun_path` and truncates rather than failing. `launchSeat` refuses an overlong
        // path up front, but a custodian can also be started directly, so verify what was actually
        // created rather than trusting that listen succeeded on the name we asked for.
        const bound = listening.address();
        if (typeof bound === "string" && bound !== launch.socket)
          throw new Error(`custodian bound ${bound} but was asked for ${launch.socket}; the path was truncated, so it would clean up a socket it never created`);
        chmodSync(launch.socket, 0o600);
        writeRecord(launch.recordPath, record);
        ready = true;
        const announced = `${JSON.stringify({ ready: true, childPid: proc.pid, custodianPid: process.pid })}\n`;
        if (launch.logPath) note(announced);
        else process.stdout.write(announced);
        armUnobservedHandoff();
        armUnattended();
        settleTerminal();
        resolve();
      } catch (e) {
        // The child outlives this process otherwise: nothing else holds its PTY.
        EndingNote.requested(launch.ending, "custody-record-failed");
        try {
          proc.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        reject(e as Error);
      }
    });
  });
}

function readLaunch(): CustodianLaunch {
  const raw = readFileSync(0, "utf8");
  if (!raw.trim()) throw new Error("custodian requires a JSON launch on stdin");
  return JSON.parse(raw) as CustodianLaunch;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const launch = readLaunch();
  runCustodian(launch).catch((err) => {
    const text = `${(err as Error).stack ?? (err as Error).message}\n`;
    try {
      if (launch.logPath) appendPrivate(launch.logPath, text);
      else process.stderr.write(text);
    } catch {
      process.stderr.write(text);
    }
    process.exit(1);
  });
}
