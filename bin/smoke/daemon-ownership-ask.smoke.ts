/**
 * Whether the installed background service runs this copy, asked until there is an answer. An unknown one is neither a yes nor a no: automatic updates wait for it,
 * the status says that it is being checked, and a stop never waits for a look that only asks.
 *
 * Run: pnpm smoke:daemon-ownership-rearm (one of its suites)
 */
import { createSuite } from "@cotal-ai/smoke-kit";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_TELEMETRY") delete process.env[key];
process.env.COTAL_DAEMON_NATIVE_SERVICE = "1";
const { askUntilKnown, trackOwnership } = await import("../daemon/ownership.js");
const { daemonPaths } = await import("../daemon/endpoint.js");
const { check, finish } = createSuite();
// The pause between two looks keeps no process alive: the service has its socket for that, this suite has this.
const alive = setInterval(() => {}, 1_000);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
type Answer = "owned" | "not-owned" | "unknown";
function asked(answers: (Answer | Error)[], ends = new AbortController()) {
  const at: number[] = [];
  const work = askUntilKnown(async () => { at.push(performance.now()); const next = answers[Math.min(at.length, answers.length) - 1]!; if (next instanceof Error) throw next; return next; }, ends.signal, 40, 90);
  return { at, work, ends };
}

for (const answer of ["owned", "not-owned"] as const) {
  const once = asked([answer]);
  check(`a definite answer is taken at once: ${answer}`, await once.work === answer && once.at.length === 1, once.at.length);
  const later = asked(["unknown", new Error("no answer"), answer]);
  check(`unknown is asked again until the answer is ${answer}`, await later.work === answer && later.at.length === 3, later.at.length);
}
const never = asked(["unknown"]);
await pause(700);
const count = never.at.length, gaps = never.at.slice(1).map((time, i) => Math.round(time - never.at[i]!));
check("an answer that stays unknown is asked with growing pauses up to the longest", count >= 4 && gaps[0]! >= 38 && gaps[1]! >= 78 && gaps.slice(2).every(gap => gap >= 88), gaps);
const from = performance.now(); never.ends.abort();
check("the end of the service ends the wait at once", await never.work === "unknown" && performance.now() - from < 50);
await pause(200);
check("and nothing is asked after it", never.at.length === count);

/** A service whose looks are answered by hand, in the order they were made. */
function service() {
  const looks: { peer?: number; ended: boolean; answer: (state: Answer) => void }[] = [];
  const tracked = trackOwnership(daemonPaths(), undefined, (_paths, _home, signal, peer) => new Promise(resolve => {
    const look = { peer: peer?.pid, ended: false, answer: (state: Answer) => { look.ended = true; resolve({ state, reason: state === "owned" ? "verified" : state === "unknown" ? "observation-failed" : "identity-differs" }); } };
    looks.push(look);
    signal?.addEventListener("abort", () => { if (!look.ended) { look.ended = true; resolve({ state: "unknown", reason: "observation-aborted" }); } });
  }));
  return { looks, tracked };
}
const stop = (pid: number) => ({ pid, birth: "1" });

{
  const { looks, tracked } = service(), ends = new AbortController();
  check("before the first answer automatic updates wait", tracked.eligible() === "pending" && !tracked.owned());
  const startup = tracked.start(ends.signal);
  looks[0]!.answer("unknown"); await startup;
  check("an unknown answer is still being checked, never a no", tracked.eligible() === "pending" && !tracked.owned(), tracked.eligible());
  const app = tracked.stopAllowed(); looks[1]!.answer("owned"); await app;
  check("a later yes counts, and is kept without another look", tracked.eligible() === true && tracked.owned() && (await tracked.stopAllowed()).state === "owned" && looks.length === 2, looks.length);
  ends.abort();
}
{
  const { looks, tracked } = service(), ends = new AbortController(), startup = tracked.start(ends.signal);
  looks[0]!.answer("not-owned"); await startup;
  check("a no is a no", tracked.eligible() === false);
  ends.abort();
}
{
  const { looks, tracked } = service();
  const question = tracked.stopAllowed(), same = tracked.stopAllowed();
  check("two that only ask share one look", looks.length === 1);
  const first = tracked.stopAllowed(stop(7));
  check("a stop doesn't wait for a look that only asks: it makes its own", looks.length === 2 && looks[0]!.ended && looks[1]!.peer === 7 && (await question).state === "unknown" && (await same).state === "unknown", looks);
  const second = tracked.stopAllowed(stop(8));
  await pause(20);
  check("a second stop waits for the first one's answer", looks.length === 2);
  looks[1]!.answer("not-owned"); await first; await pause(20);
  check("and then makes its own look", looks.length === 3 && looks[2]!.peer === 8, looks.length);
  looks[2]!.answer("owned");
  check("whose answer it gets", (await second).state === "owned" && tracked.owned());
}
clearInterval(alive);
finish();
