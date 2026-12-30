/** Stopping one recorded local process: the stop `cotal down` runs for every component, and the
 *  one every manager, delivery and user-auth teardown shares through `stopManager`, `stopDelivery`
 *  and `stopAuthService`. */
import { closeSync, existsSync, linkSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  CommandFailure, NATS_PIDFILE, assertRecordIdentity, commandIsCotalServiceManager, identityLegacyWarning, identityUncertaintyRefusal, localProcessPath, parsePid, probeLiveness,
  readPidfile, readProcessCommand, removePidPair, requestLocalStop, stopReservationPath, verifyIdentityPin,
  type LocalProcess, type LocalProcessContext, type ProcessIdentityRecord,
} from "@cotal-ai/workspace";
import { c } from "../ui.js";
import { shellWord } from "./endpoint-errors.js";
import { recordForegroundBrokerStop } from "./foreground-broker-stop.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let signalled: LocalProcess | undefined;

/** The component this process has signalled to stop and not yet seen exit, while its stop waits. */
export function stopInFlight(): LocalProcess | undefined {
  return signalled;
}

export function processRecorded(component: LocalProcess, context: LocalProcessContext): boolean {
  return existsSync(localProcessPath(component.pidFile, context)) || (component.artifacts ?? []).map((artifact) => localProcessPath(artifact, context)).some(existsSync);
}

/** The refusal of a pidfile whose content is not a pid. It names no process, so nothing is signalled
 *  and the record is kept: no lookup can show that no process stands behind it. */
export class UnattributableRecord extends Error {
  constructor(readonly label: string, readonly path: string, content: string) {
    super(`the ${label} pidfile at ${path} holds content that is not a pid (${JSON.stringify(content)}), so it names no process and cotal cannot tell whether a ${label} still runs; refusing to remove it or report a clean stop`);
  }
}

/** The steps a Next names for a pidfile that names no process: first the check only the operator can
 *  make, because no answer or registration on the mesh shows that the process exited, then the removal. */
export function unattributableRecordSteps(label: string, path: string): { check: string; removal: { command: string; description: string } } {
  return {
    check: `The ${label} pidfile names no process, so cotal cannot check whether a ${label} still runs for this folder, and one that does not answer on the mesh may still be running. Confirm yourself that none runs before you remove that file.`,
    removal: { command: `rm ${shellWord(path)}`, description: `Remove it once no ${label} runs for this folder` },
  };
}

export interface StopLocalProcessOptions {
  /** Runs while this caller holds the `.stopping` reservation, after exact target verification and
   * immediately before the stop request. Throwing aborts without signalling and preserves the pid record. */
  beforeSignal?: (attempt: {
    target: { pid: number; token: string } | { pid: number; token?: undefined };
    stopper: { pid: number; marker: string };
  }) => void;
  /** After the grace period, while this caller still owns the verified process reservation. */
  beforeForce?: (target: ProcessIdentityRecord) => void;
  /** Runs, still under the reservation, when a stop that entered `beforeSignal` ends without a
   * confirmed stop. It undoes what `beforeSignal` published: done after the reservation is released,
   * the undo could remove what the next stop to take the reservation published. */
  afterFailedSignal?: () => void;
  /** Runs after a submitted stop confirmed exit, before the caller clears the process records. */
  afterExit?: () => void;
  /** The pid the caller decided to stop. A record naming another pid, an absent record or an empty
   *  husk cannot confirm that target stopped. Leave those records and artifacts untouched and return false. */
  pid?: number;
}

/** Take a stop reservation at `marker` for this process, refusing while another live stop holds it.
 *  The caller removes `marker` when its stop is over. */
function reserveStop(name: string, marker: string): void {
  let markerFd: number | undefined;
  for (;;) {
    // ATOMIC publish (the pid-slot pattern): fill a private temp inode with our pid FIRST, then
    // `link(2)` it as the marker - a no-overwrite atomic op. A contender therefore never observes an
    // empty marker mid-publish; the old `openSync(marker,"wx")` then `writeFileSync` left exactly
    // that window, and a reader in it saw owner=undefined and reclaimed a LIVE owner's reservation
    // (mutual exclusion defeated). The published name and the held fd both keep the inode alive.
    const temp = `${marker}.${process.pid}.${randomBytes(4).toString("hex")}`;
    try {
      markerFd = openSync(temp, "wx", 0o600);
      writeFileSync(markerFd, String(process.pid));
      linkSync(temp, marker); // EEXIST here = the marker is already held
      rmSync(temp, { force: true });
      break;
    } catch (e) {
      if (markerFd !== undefined) {
        closeSync(markerFd);
        markerFd = undefined;
      }
      try { rmSync(temp, { force: true }); } catch { /* never created, or already gone */ }
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let owner: number | undefined;
      try {
        owner = parsePid(readFileSync(marker, "utf8"));
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException).code === "ENOENT") continue; // holder released between publish-refusal and read
        throw readErr;
      }
      // The atomic publish above is what closes the race: a LIVE `down` holding the marker always
      // wrote its own POSITIVE pid into it (no empty/partial window), so a live holder is always a
      // valid pid that is alive/EPERM/unknown - and THOSE we never reclaim (that is the mutual
      // exclusion). An UNATTRIBUTABLE marker (empty / 0 / negative / garbled) therefore cannot
      // represent a live holder; it is a stale or crashed reservation, and reclaiming it is both safe
      // and required so a crashed `down` never wedges the next one. So: reclaim an unattributable
      // owner or a valid pid PROVEN dead (ESRCH); refuse only a valid pid that is alive or whose
      // liveness we cannot confirm.
      if (owner !== undefined && probeLiveness(owner) !== "dead")
        throw new Error(`${name} is already being stopped by another process (pid ${owner})`);
      rmSync(marker, { force: true });
    }
  }
  closeSync(markerFd);
}

/** Stop one recorded process and await its actual exit before the next dependency is stopped. */
export async function stopLocalProcess(
  component: LocalProcess,
  context: LocalProcessContext,
  options: StopLocalProcessOptions = {},
): Promise<boolean> {
  const pidPath = localProcessPath(component.pidFile, context);
  const found = processRecorded(component, context);
  const rawPid = readPidfile(pidPath);
  // Artifact-only and empty-husk cleanup is valid for an unbound stop, but says nothing about a
  // process a caller already judged live. A pid-bound stop must not report that cleanup as its stop.
  if (options.pid !== undefined && (rawPid === undefined || rawPid === "")) return false;
  if (rawPid === undefined) return found;

  if (rawPid.startsWith("removing:")) {
    // A live `ext remove` always records its own positive pid, so only a dead pid or a non-pid owner
    // is stale; an owner whose liveness the kernel will not confirm may still be removing the extension.
    const owner = parsePid(rawPid.slice("removing:".length));
    const liveness = owner === undefined ? "dead" : probeLiveness(owner);
    throw new Error(
      liveness === "alive"
        ? `${component.name} extension removal is in progress (pid ${owner})`
        : liveness === "dead"
          ? `${component.name} has a stale extension-removal reservation at ${pidPath} - remove that file and retry`
          : `${component.name} has an extension-removal reservation at ${pidPath} (pid ${owner}) whose liveness could not be confirmed; its pidfile was preserved`,
    );
  }
  const pid = parsePid(rawPid);
  if (options.pid !== undefined && pid !== undefined && pid !== options.pid) return false;
  const marker = stopReservationPath(pidPath);
  reserveStop(component.name, marker);

  let stopped = false;
  let authorized = false;
  let stoppedPin: ProcessIdentityRecord | undefined;
  const changedRecord = () => new Error(`${component.label} record at ${pidPath} changed during shutdown. The replacement record was kept. Run the command again.`);
  const cooperative = process.platform === "win32" && component.cooperativeStop === true;
  let cleanupRequest: ((gone: boolean) => void) | undefined;
  try {
    if (pid === undefined) {
      // An EMPTY pidfile is a pre-protocol husk (no process behind it) and is safe to clear. Any
      // OTHER unattributable content (garbled, fractional, out-of-range - anything `parsePid`
      // rejects) may still front a LIVE process we cannot identify or signal; removing it would
      // orphan that process while reporting a clean stop (the signer-orphan this slice must not do).
      // Refuse loud and preserve it.
      if (rawPid === "") {
        console.log(c.dim(`${component.label} had an empty pidfile.`));
        stopped = true; // husk cleared in `finally`
        return true;
      }
      throw new UnattributableRecord(component.label, pidPath, rawPid);
    }
    // #969 OPEN-VERIFY-TERMINATE: identity before signal. This is the path every manager, delivery
    // and user-auth stop takes, and the one `cotal down` uses for the BROKER, the web dashboard and
    // every extension component, so all of them share one identity rule. A pin that names another
    // start clears the stale record: the recorded process is gone and the live one is
    // not signalled, whichever component the record belongs to.
    const identity = verifyIdentityPin(pidPath);
    if (readPidfile(pidPath) !== rawPid || ((identity.kind === "match" || identity.kind === "mismatch") && identity.record.pid !== pid)) throw changedRecord();
    if (identity.kind === "mismatch") {
      if (options.pid !== undefined) return false;
      if (!removePidPair(pidPath, rawPid, identity.record)) throw changedRecord();
      console.error(`! removed the stale ${component.label} record ${pidPath}: pid ${pid} was reused by another process`);
      return true;
    }
    // One attribution, from the descriptor, and only where the pin has nothing to say (#1528, #3701).
    // A readable command that is not this component's means a legacy record outlived its process and
    // the pid was reused. Signalling it would kill an unrelated process; the stale record goes. A
    // command that cannot be read proves nothing.
    if (identity.kind === "legacy" && component.isOwnCommand) {
      const command = readProcessCommand(pid);
      if (command.kind === "command" && !component.isOwnCommand(command.command)) {
        console.error(`! ${component.label} pid ${pid} is alive but is running \`${command.command}\`, which is not the ${component.label} - not signalling it; removing the stale record instead.`);
        stopped = true;
        return true;
      }
    }
    if (identity.kind === "legacy") {
      if (cooperative) throw new Error(`${component.label} has no creation identity for cooperative shutdown; stop it with its original supervisor`);
      console.error(identityLegacyWarning(component.label, pidPath));
    } else if (identity.kind === "no-pid") {
      // verifyIdentityPin rereads the pidfile. A record removed, emptied or replaced after the first
      // read is no longer the pid this stop parsed, so that cached pid is not signalled and the
      // record that remains is kept for the next attempt.
      throw new Error(`${component.label} pidfile at ${pidPath} no longer holds the pid this stop read - refusing to signal it or remove the record. Rerun this command.`);
    } else if (identity.kind !== "match" && identity.kind !== "gone") throw identityUncertaintyRefusal(component.label, pidPath, identity);
    // The beforeSignal hook authorizes an action against a LIVE exact process. A pinned record whose
    // process is already ESRCH-gone needs no spare capability or destructive intent because no signal
    // will be sent. Clear that stale record directly, preserving the hook's documented placement
    // immediately before SIGTERM and avoiding a false "identity is not pinned" refusal on cleanup.
    if (identity.kind === "gone") {
      if (!removePidPair(pidPath, rawPid, "gone")) throw changedRecord();
      console.log(c.dim(`${component.label} (pid ${pid}) was not running.`));
      return true;
    }
    // Native manager service custody exists only on Linux. win32 has no argv source, so its
    // cooperative stop of a pinned legacy manager is not an unreadable-role ambiguity.
    const role = readProcessCommand(pid);
    const windowsCooperative = cooperative && role.kind === "unreadable";
    if (role.kind === "command" && commandIsCotalServiceManager(role.command) || component.name === "manager" && role.kind !== "command" && !windowsCooperative) throw new CommandFailure("refused", "UNSUPPORTED", "legacy shutdown cannot control a native manager service or an unreadable manager role; use service stop with its exact owned instance and native impact review. No signal was sent");
    authorized = true;
    const attempt = {
      target: identity.kind === "match" ? identity.record : { pid },
      stopper: { pid: process.pid, marker },
    };
    if (identity.kind === "match") stoppedPin = identity.record;
    // The authorization hook can outlast a process. Check the same incarnation again before any
    // signal, and never escalate at a PID that changed hands while we waited.
    const state = () => {
      if (!stoppedPin) return probeLiveness(pid);
      const current = assertRecordIdentity(stoppedPin);
      return current.kind === "match" ? "alive" : current.kind === "unpinned" ? "unknown" : "dead";
    };
    options.beforeSignal?.(attempt);
    if (readPidfile(pidPath) !== rawPid) throw changedRecord();
    const before = state();
    if (before === "dead") { stopped = true; return true; }
    if (stoppedPin) {
      const current = verifyIdentityPin(pidPath);
      if (current.kind !== "match" || current.record.pid !== pid || current.record.token !== stoppedPin.token) throw changedRecord();
    }
    let delivered = false;
    try {
      if (cooperative) cleanupRequest = requestLocalStop(pidPath, attempt);
      else delivered = process.kill(pid, "SIGTERM");
    } catch (e) {
      // ONLY an ESRCH proves the process is already gone (safe to clear). EPERM (exists, another
      // user's) or any other errno (EIO, argument errors, unknown) means we could NOT confirm death
      // - reporting it stopped and removing its record would orphan a live process. Fail loud, keep
      // the record. A two-state "not alive => gone" is exactly the bug: `unknown` is not `dead`.
      if ((e as NodeJS.ErrnoException).code === "ESRCH" || (cooperative && probeLiveness(pid) === "dead")) {
        console.log(c.dim(`${component.label} (pid ${pid}) was not running.`));
        stopped = true;
        return true;
      }
      throw new Error(`could not ${cooperative ? "request cooperative shutdown for" : "signal"} ${component.label} (pid ${pid}) (${(e as NodeJS.ErrnoException).code ?? (cooperative ? (e as Error).message : "unknown error")}) - refusing to report it stopped or remove its record; stop it manually`);
    }
    signalled = component;
    // Wait for CONFIRMED death (ESRCH), escalating to SIGKILL; `unknown`/`alive` both keep us
    // waiting, and if death is never confirmed the record is preserved (never deleted on a guess).
    // Cooperative authentication can spend fifteen seconds reading the stopper's native identity;
    // allow that bound and the daemon's cleanup before escalation, without waiting for a lease TTL.
    const graceDeadline = Date.now() + (cooperative ? 20_000 : 15_000);
    while (state() !== "dead" && Date.now() < graceDeadline) await sleep(100);
    const afterGrace = state();
    if (afterGrace === "alive" || (!stoppedPin && afterGrace === "unknown")) {
      if (stoppedPin) options.beforeForce?.(stoppedPin);
      if (state() === "alive" || (!stoppedPin && state() === "unknown")) {
        try { process.kill(pid, "SIGKILL"); } catch { /* raced to exit */ }
      }
      const hardDeadline = Date.now() + 3_000;
      while (state() !== "dead" && Date.now() < hardDeadline) await sleep(100);
    }
    if (state() !== "dead")
      throw new Error(`${component.label} (pid ${pid}) did not exit, or its death could not be confirmed; its pidfile was preserved`);
    stopped = true;
    if (process.platform === "win32" && component.pidFile === NATS_PIDFILE && stoppedPin && delivered) recordForegroundBrokerStop(pidPath, stoppedPin);
    options.afterExit?.();
    console.log(c.green(`✓ stopped ${component.label} (pid ${pid})`));
    return true;
  } finally {
    signalled = undefined;
    // Remove only a settled record. An unknown exit keeps the pair, and a same-PID successor's
    // creation pin keeps its new pair intact (#969, #1238).
    try {
      if (stopped) {
        if (!removePidPair(pidPath, rawPid, stoppedPin)) throw changedRecord();
      } else if (authorized) options.afterFailedSignal?.();
    } finally {
      // Both cleanups stay under this attempt's reservation, even when either one throws.
      try { cleanupRequest?.(stopped); }
      finally { rmSync(marker, { force: true }); }
    }
  }
}
