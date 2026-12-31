/**
 * Child process for `update-archive-interrupt.smoke.ts` on Windows. It runs the real release archive check
 * (`startRecoveryArchiveCheck`, which goes through `interruptibleArchives`) over the real `runNpmAsync`, against
 * whatever npm.cmd is first on PATH. Once the suite has written `go` into the folder it is given, it raises the
 * signal on itself with `process.emit`, so Windows delivers nothing: this exercises the reaction to the signal.
 *
 * If the check ends without ending this process, it writes `answered` with the outcome and exits 3.
 *
 * Usage: _update-archive-interrupt-driver.ts <folder> <SIGINT|SIGHUP>
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runNpmAsync } from "../src/commands/update-process.js";
import { startRecoveryArchiveCheck } from "../src/commands/update-release.js";
import type { UpdateRuntime } from "../src/commands/update.js";

const [folder, signal] = process.argv.slice(2);
if (folder === undefined || (signal !== "SIGINT" && signal !== "SIGHUP")) throw new Error("usage: _update-archive-interrupt-driver.ts <folder> <SIGINT|SIGHUP>");

const rt = { npmAsync: runNpmAsync, archiveViewLimitMs: 120_000, archiveCacheLimitMs: 120_000 } as unknown as UpdateRuntime;
const check = startRecoveryArchiveCheck("8.8.8", rt);
const outcome = check.wait().then(() => "passed", (error: Error) => error.message);

for (const end = Date.now() + 60_000; !existsSync(join(folder, "go")) && Date.now() < end;) await new Promise((done) => setTimeout(done, 20));
process.emit(signal, signal);

writeFileSync(join(folder, "answered"), await outcome);
process.exit(3);
