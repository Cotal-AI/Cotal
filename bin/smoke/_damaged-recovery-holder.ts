/**
 * Child process for `daemon-damaged-update-recovery.smoke.ts`: a live update owner.
 *
 * It takes the real update closure lock of the Cotal home it is given, writes a valid recovery record that names itself as owner, writes
 * `held` into the folder it is given, and keeps both until the suite writes `done` there. It then releases the lock and exits.
 *
 * Usage: _damaged-recovery-holder.ts <cotal-home> <folder>
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireLock, processStartToken } from "@cotal-ai/core";

const [home, folder] = process.argv.slice(2);
if (home === undefined || folder === undefined) throw new Error("usage: _damaged-recovery-holder.ts <cotal-home> <folder>");

mkdirSync(home, { recursive: true, mode: 0o700 });
const lock = acquireLock(join(home, ".update-closure.lock"), { waitMs: 0, label: "update closure" });
const owner = { pid: process.pid, start: processStartToken(process.pid) ?? "", nonce: lock.nonce };
writeFileSync(join(home, "update-recovery.json"), `${JSON.stringify({
  v: 1, previous: "0.0.1", target: "0.0.2", installed: "0.0.1", phase: "replacing", reason: "x", recordedAt: "2026-01-01T00:00:00.000Z", owner,
}, null, 2)}\n`, { mode: 0o600 });
writeFileSync(join(folder, "held"), "1");

for (const end = Date.now() + 120_000; !existsSync(join(folder, "done")) && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 50));
lock.release();
