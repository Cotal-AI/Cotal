/** Setup says it is still waiting, every 10 seconds, while the sign-in provider or the agent host is slow. A fake clock drives the timer.
 *  At a terminal it asks again while nothing answers. */
import { mock } from "node:test";
import { createSuite } from "@cotal-ai/smoke-kit";
import { askUntilAnswered, reportWhileWaiting } from "../daemon/setup-wait.js";
import type { SetupStep } from "../daemon/setup.js";

const { check, finish } = createSuite();
type Row = { line: string; progress?: SetupStep };
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

mock.timers.enable({ apis: ["setInterval"] });

function pending<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

{
  const rows: Row[] = [];
  const work = pending<string>();
  const waiting = reportWhileWaiting((line, progress) => rows.push({ line, progress }), "sign-in", "still waiting for the sign-in provider", () => work.promise);
  mock.timers.tick(9_999);
  check("W1 nothing is said before the first 10 seconds", rows.length === 0, rows);
  mock.timers.tick(1);
  mock.timers.tick(10_000);
  mock.timers.tick(10_000);
  work.resolve("answered");
  check("W1 the answer is returned unchanged", await waiting === "answered");
  check("W1 one line per 10 seconds, counting the seconds", rows.map(row => row.line).join("|")
    === "sign-in: still waiting for the sign-in provider (10 s)|sign-in: still waiting for the sign-in provider (20 s)|sign-in: still waiting for the sign-in provider (30 s)", rows);
  check("W1 each line carries its step as running, for the app", rows.every(row => row.progress?.step === "sign-in" && row.progress.outcome === "running" && row.progress.detail === row.line.slice("sign-in: ".length)), rows);
  mock.timers.tick(60_000);
  check("W1 it says nothing once the work has answered", rows.length === 3, rows);
}

{
  const rows: Row[] = [];
  await reportWhileWaiting(line => rows.push({ line }), "discover", "still waiting for the sign-in provider", async () => "fast");
  mock.timers.tick(60_000);
  check("W2 work that answers at once says nothing", rows.length === 0, rows);
}

{
  const rows: Row[] = [];
  const work = pending<string>();
  const waiting = reportWhileWaiting(line => rows.push({ line }), "connect", "still starting the agent host", () => work.promise);
  mock.timers.tick(10_000);
  work.reject(new Error("refused by the host"));
  const failure = await waiting.then(() => undefined, error => error as Error);
  mock.timers.tick(60_000);
  await settle();
  check("W3 a failure passes through as it was", failure?.message === "refused by the host", failure);
  check("W3 no line is said after a failure", rows.length === 1 && rows[0]!.line === "connect: still starting the agent host (10 s)", rows);
}

{
  const rows: number[] = [];
  const work = pending<void>();
  let clock = 0;
  const waiting = reportWhileWaiting(() => rows.push(clock), "sign-in", "still waiting for the sign-in provider", () => work.promise, 10_000);
  for (; clock < 125_000; clock += 1_000) mock.timers.tick(1_000);
  work.resolve();
  await waiting;
  const gaps = rows.map((at, index) => at - (rows[index - 1] ?? 0));
  check("W4 over two minutes of waiting, no silence is longer than 10 seconds", gaps.length === 12 && Math.max(...gaps) <= 10_000, { rows, gaps });
}

mock.timers.reset();

{
  const answers = ["silent", "silent", "silent", "ready"], silent = (answer: string) => answer === "silent" ? "the space's sign-in provider could not be reached" : undefined;
  const run = async (keepAsking: boolean, signal?: AbortSignal, stop?: () => void) => {
    const rows: Row[] = [];
    let asked = 0;
    const end = await askUntilAnswered({ keepAsking, signal, report: (line, progress) => { rows.push({ line, progress }); if (rows.length === 2) stop?.(); } }, "sign-in", async () => answers[asked++]!, silent, [0, 1])
      .catch((error: unknown) => error as { native?: { code?: string } });
    return { end, asked, rows };
  };
  const person = await run(true);
  check("W5 at a terminal it asks until something answers", "answer" in person.end && person.end.answer === "ready" && person.end.waited && person.asked === 4, person);
  check("W5 it says once what is silent and how to stop, then that it asks again", person.rows.map(row => row.line).join("|")
    === "sign-in: the space's sign-in provider could not be reached. Cotal asks again until it answers. Press Ctrl+C to stop.|sign-in: still no answer, asking again|sign-in: still no answer, asking again", person.rows);
  const script = await run(false);
  check("W6 without a person the first answer counts", "answer" in script.end && script.end.answer === "silent" && !script.end.waited && script.asked === 1 && script.rows.length === 0, script);
  const stop = new AbortController(), stopped = await run(true, stop.signal, () => stop.abort());
  check("W7 a stop ends the wait at once", "native" in stopped.end && stopped.end.native?.code === "CANCELLED" && stopped.asked === 2, stopped);
}

finish();
