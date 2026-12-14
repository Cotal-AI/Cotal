/**
 * One automatic updater, driven for a fixed number of ticks, for auto-update-unwritable-install.smoke.ts.
 *
 * The daemon's updater with its test option for a detached child: it runs `cotal update --self` with COTAL_AUTO_UPDATE=1 as a plain process, at the
 * installed entry named by DRIVER_ENTRY. A tick is a 30 second timer, so the driver waits DRIVER_WAITS of them, waits for a launched updater to end, and
 * exits 0 only when none is left running. Each time the scheduler is about to start an updater it notes the time in DRIVER_ATTEMPTS_FILE, so an attempt is
 * counted even when the updater stops before it reads a release. It reads its homes and PATH from its environment and imports nothing that redirects them.
 */
import { appendFileSync } from "node:fs";
import { automaticUpdates } from "../daemon/auto-update.js";

const entry = process.env.DRIVER_ENTRY;
const version = process.env.DRIVER_VERSION;
const attempts = process.env.DRIVER_ATTEMPTS_FILE;
const waits = Number(process.env.DRIVER_WAITS);
if (!entry || !version || !attempts || !Number.isInteger(waits) || waits < 1) throw new Error("the driver needs its entry, version, attempts file and number of ticks");

// The identity the built-ins bootstrap gives a process started from the installed copy: the updater starts at the logical entry.
Reflect.set(globalThis, Symbol.for("cotal.execution.identity"), Object.freeze({ logicalEntry: entry, loadedEntry: entry }));

const updater = automaticUpdates({
  version, testDetachedUpdater: true, eligible: () => true, abort: async () => {}, report: () => {},
  prepare: async () => { appendFileSync(attempts, `${Date.now()}\n`); },
});
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
await sleep(waits * 30_000 + 2_000);
// An updater launched in the last tick is waited for, so none outlives the driver.
for (let seconds = 0; seconds < 90 && updater.updating(); seconds++) await sleep(1_000);
const settled = !updater.updating();
await updater.close();
process.exitCode = settled ? 0 : 1;
