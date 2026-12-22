/** The foreground hold after the stack's start: it watches the stack's lifetime once a second, starts
 *  delivery and then auth again when they end themselves, and takes one way out on a stop signal, a
 *  hangup, a broker crash or the relaunch cap. */
import { handOverStartupNotice } from "../lib/interrupt-notice.js";
import { foregroundStackEnd, hangupForegroundStack } from "../lib/foreground-hold.js";
import { stackRelaunchers } from "../lib/stack-relaunch.js";
import { readStackJournal, type StackJournal } from "../lib/stack-journal.js";
import { stopForegroundStack } from "./stack-down.js";

/** Hold `root`'s stack until a way out. `held` is the journal the start returned, if any;
 *  `releaseStart` removes the start's own signal handlers once these are installed. */
export function holdAfterStart(root: string, space: string, outsideCmd: string[] | undefined, held: StackJournal | void, releaseStart: () => void, releaseRestoreNotice?: () => void): Promise<void> {
  return new Promise<void>((resolveHold) => {
    const observed = held ?? (() => { try { return readStackJournal(root)?.journal; } catch { return undefined; } })();
    const relaunchers = observed ? stackRelaunchers(root, observed) : [];
    let stopping = false, ticking = false;
    // Every way out of the hold first stops new relaunch attempts and the lifetime check, at once, then
    // waits for an attempt in flight to settle while the hold record and these signal handlers stay in
    // place. An attempt holds the stack lock until its start settles, bounded by the member's readiness
    // deadline. Only then are the handlers removed and the way out taken, once.
    const drain = (): Promise<unknown> => {
      stopping = true;
      for (const relauncher of relaunchers) relauncher.cancel();
      clearInterval(lifetime);
      return Promise.all(relaunchers.map((relauncher) => relauncher.settled()));
    };
    const release = () => { process.off("SIGINT", interrupt); process.off("SIGTERM", terminate); process.off("SIGHUP", hangup); };
    const end = (code: number) => {
      void drain().then(() => { release(); process.exitCode = code; resolveHold(); });
    };
    const checkLifetime = () => {
      if (stopping || ticking) return;
      const code = foregroundStackEnd(root, observed);
      if (code !== undefined) { end(code); return; }
      ticking = true;
      void (async () => {
        for (const relauncher of relaunchers) {
          const capped = await relauncher.tick();
          if (capped !== undefined && !stopping) { end(capped); return; }
        }
      })().finally(() => { ticking = false; });
    }, lifetime = setInterval(checkLifetime, 1000);
    const stop = (signal: "SIGINT" | "SIGTERM") => {
      if (stopping) return;
      if (relaunchers.some((relauncher) => relauncher.busy())) process.stderr.write("Stop requested; the whole-stack stop runs once the start settles\n");
      void drain().then(() => { release(); return stopForegroundStack(root, signal, false, observed?.space); }).finally(resolveHold);
    };
    const interrupt = () => stop("SIGINT");
    const terminate = () => stop("SIGTERM");
    // A hangup takes no relaunch step of its own. Once any attempt has settled, a stack that already
    // ended is reported as it is; otherwise the stack is left running and the command exits 129.
    const hangup = () => {
      if (stopping) return;
      void drain().then(() => {
        const code = foregroundStackEnd(root, observed);
        release();
        if (code !== undefined) { process.exitCode = code; resolveHold(); return; }
        hangupForegroundStack(root, space, outsideCmd);
      });
    };
    process.on("SIGINT", interrupt); process.on("SIGTERM", terminate); process.on("SIGHUP", hangup);
    releaseStart();
    handOverStartupNotice();
    releaseRestoreNotice?.();
  });
}
