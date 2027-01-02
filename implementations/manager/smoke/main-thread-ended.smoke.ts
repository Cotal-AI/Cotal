/**
 * A program whose main thread has ended while another of its threads goes on. Linux lists it as a zombie then, like one
 * that has ended and waits to be collected. The Manager's proofs that an agent's program has ended have to tell the two
 * apart, because they free the agent's name. No broker and no Manager.
 *
 * Run: pnpm smoke:manager-main-thread-ended
 */
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { statRuns as coreStatRuns } from "@cotal-ai/core";
import { processStatFields, statRuns } from "@cotal-ai/seat";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { processGroupMembers } from "@cotal-ai/workspace";
import { livingRecorded, recordPair, signalRecorded, type RecordedPair } from "../src/runtime/recorded-processes.js";
import { recordedProcessExited } from "../src/runtime/stopped-processes.js";

if (process.platform !== "linux") skipSuite("only Linux lists a program by its main thread");
const { check, finish } = createSuite();

const HALF_ENDED = "import ctypes, threading, time; threading.Thread(target=time.sleep, args=(120,)).start(); time.sleep(1); ctypes.CDLL(None).pthread_exit(None)";
const started: number[] = [];
const listed = (pid: number): string | undefined => processStatFields(pid)?.[0];
async function until(what: string, reached: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) { if (reached()) return; await delay(100); }
  throw new Error(`not reached in 10s: ${what}`);
}
/** What each proof says of `pair`, whose pid leads a group of its own. */
const proofs = (pair: RecordedPair) => ({
  listed: listed(pair.pid), exited: recordedProcessExited(pair), living: livingRecorded(new Map([["it", pair]])).length,
  members: processGroupMembers(pair.pid, true).length,
  runs: [coreStatRuns, statRuns].map((runs) => { const fields = processStatFields(pair.pid); return fields !== undefined && runs(fields); }),
});
const same = (seen: unknown, wanted: unknown): boolean => JSON.stringify(seen) === JSON.stringify(wanted);

try {
  const half = spawn("python3", ["-I", "-c", HALF_ENDED], { detached: true, stdio: "ignore" });
  started.push(half.pid!);
  await until("the program runs", () => listed(half.pid!) !== undefined);
  const pair = recordPair(half.pid!)!;
  await until("its main thread has ended", () => listed(pair.pid) === "Z");
  const seen = proofs(pair);
  check("while another thread goes on, every proof says that the program runs", same(seen, { listed: "Z", exited: false, living: 1, members: 1, runs: [true, true] }), seen);
  const asked = signalRecorded(pair);
  await until("the program ended", () => listed(pair.pid) === undefined);
  check("a stop asks it to end, and then it is gone", asked === "terminated" && recordedProcessExited(pair) && signalRecorded({ ...pair, termAt: undefined }) === "gone", asked);

  // Its parent never collects this one, so it stays listed after its end.
  const careless = spawn("/bin/sh", ["-c", "setsid sleep 2 & echo $!; exec sleep 120"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  started.push(careless.pid!);
  const pid = Number(String(await new Promise((done) => careless.stdout.once("data", done))).trim());
  started.push(pid);
  const ended = recordPair(pid)!;
  await until("it has ended", () => listed(pid) === "Z");
  const after = proofs(ended);
  check("a program that has ended and isn't collected still counts as ended", same(after, { listed: "Z", exited: true, living: 0, members: 0, runs: [false, false] }) && signalRecorded(ended) === "gone", after);
} finally {
  for (const pid of started) for (const target of [-pid, pid]) try { process.kill(target, "SIGKILL"); } catch { /* it has ended */ }
}
finish();
