/** This computer's vitals for somebody who is looking at them in the account, many times a minute instead of once. The account says when. */
import { setTimeout as delay } from "node:timers/promises";
import { AccountMachineLiveRefused, askAccountMachineWatch, sendAccountMachineVitals } from "@cotal-ai/auth";
import { measureWatchedVitals, type ComputerVitals } from "@cotal-ai/manager/vitals";
import { accountRetryDelayMs } from "./account-retry.js";

/** The shortest time from one question to the next, so answers that come back at once never become a loop without a pause: after samples, and where nobody looked. */
const ASK_AGAIN_MS = 1_000, ASK_IDLE_MS = 10_000;

/** What the poll of one account knows: its server and this computer's id there, whether that server has the question, and what ends the account here. */
export interface WatchedAccount { state: { mode: string; idpUrl?: string; machineId?: string }; watch?: boolean; abort: AbortController }
type To = { dir: string; idpUrl: string; machineId: string; signal: AbortSignal };
interface Followed { stop?: AbortController; failures: number; since: number; notBefore: number }

const calls = { ask: askAccountMachineWatch, send: sendAccountMachineVitals, measure: measureWatchedVitals };

/** `latest` is the last ordinary sample. A sample for a viewer takes its disks from there, so no program runs and no volume is read for it. */
export function createAccountWatches(home: string, latest: () => ComputerVitals | undefined, log: (line: string) => void, { ask, send, measure } = calls) {
  // One entry for each account's stay on this computer: a new sign-in brings a new abort controller, and with it a new start.
  const accounts = new WeakMap<AbortController, Followed>(), running = new Map<Promise<void>, AbortController>();

  /** Send one sample per interval for as long as the answer said, or until the account answers that nobody looks any more. */
  const show = async (to: To, { intervalMs, forMs }: { intervalMs: number; forMs: number }) => {
    const until = performance.now() + forMs;
    const failed: unknown[] = [];
    let looking = true, sending: Promise<void> | undefined;
    while (looking && !failed.length && until - performance.now() >= intervalMs) {
      const from = performance.now(), disks = latest()?.filesystems;
      const sample = disks && await measure(disks, intervalMs, to.signal).catch(() => undefined);
      to.signal.throwIfAborted();
      // The answer to the one before may have come while this one was measured.
      if (!looking || failed.length) break;
      if (!sample) { await delay(Math.max(0, from + intervalMs - performance.now()), undefined, { signal: to.signal }); continue; }
      // While the server still reads a sample, the next one is left out, not queued.
      sending ??= send({ ...to, vitals: sample }).then(kept => { looking &&= kept; }, (error: unknown) => { failed.push(error); }).finally(() => { sending = undefined; });
    }
    await sending;
    if (failed.length) throw failed[0];
  };

  const run = async (to: To, account: Followed) => {
    try {
      for (;;) {
        const asked = performance.now(), watch = await ask(to);
        if (account.failures) log("daemon: account computer live vitals are reachable");
        account.failures = 0;
        if (watch) await show(to, watch);
        await delay(Math.max(0, asked + (watch ? ASK_AGAIN_MS : ASK_IDLE_MS) - performance.now()), undefined, { signal: to.signal });
      }
    } catch (error) {
      if (to.signal.aborted) return;
      const refused = error instanceof AccountMachineLiveRefused ? error : undefined, now = Date.now();
      if (!account.failures++) { account.since = now; log(`daemon: account computer live vitals are retrying (${refused?.status ?? (error instanceof Error ? error.constructor.name : "unknown")})`); }
      account.notBefore = now + accountRetryDelayMs(account.failures, refused?.retryAfterMs, now - account.since);
    }
  };

  return {
    /** After each answered poll. Starts asking where the server has the question and nothing asks yet, and ends it where the server or the sign-in is gone. */
    follow({ state, watch, abort }: WatchedAccount): void {
      const account = accounts.get(abort) ?? { failures: 0, since: 0, notBefore: 0 };
      accounts.set(abort, account);
      if (watch !== true || state.mode !== "account" || !state.idpUrl || !state.machineId || abort.signal.aborted) { account.stop?.abort(); return; }
      if (account.stop || account.notBefore > Date.now()) return;
      const stop = account.stop = new AbortController();
      const work: Promise<void> = run({ dir: home, idpUrl: state.idpUrl, machineId: state.machineId, signal: AbortSignal.any([abort.signal, stop.signal]) }, account)
        .finally(() => { account.stop = undefined; running.delete(work); });
      running.set(work, stop);
    },
    /** End every question and sample now. The account's next answered poll may start them again. */
    async stop(): Promise<void> {
      for (const stop of running.values()) stop.abort();
      await Promise.all(running.keys());
    },
  };
}
