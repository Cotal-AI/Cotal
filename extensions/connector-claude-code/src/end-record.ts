import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writePrivateRecord } from "@cotal-ai/core/secret-fs";

/** The ways a seat's connector process ends that it can still write down itself. */
export type SeatEnd = "input-closed" | "asked" | "signal" | "start-failed" | "crashed" | "exit";

/** What one connector process leaves for the next: itself, and its end once it knows one. `detail` is a signal, an error's code or
 *  class, or an exit code. An error's text is never kept, because it can quote an address or a path. */
interface EndRecord { pid: number; started: number; ended?: number; cause?: SeatEnd; detail?: string }

const FILE = "server-end.json";
const DETAIL = /^[A-Za-z0-9_]{1,60}$/;

const WORDS: Record<SeatEnd, string> = {
  "input-closed": "Claude Code closed its input",
  asked: "the Manager asked it to stop",
  signal: "it got a signal",
  "start-failed": "its start failed",
  crashed: "an unexpected error ended it",
  exit: "it exited by itself",
};

function readEnd(path: string): EndRecord | undefined {
  try {
    const { pid, started, ended, cause, detail } = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (!Number.isSafeInteger(pid) || (pid as number) <= 0 || !isTime(started)) return undefined;
    const known = isTime(ended) && typeof cause === "string" && Object.hasOwn(WORDS, cause);
    return { pid: pid as number, started, ...(known && { ended, cause: cause as SeatEnd, ...(typeof detail === "string" && DETAIL.test(detail) && { detail }) }) };
  } catch {
    return undefined;
  }
}

const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 8.64e15;

/** Anything but "no such process" counts as running: a process that may still run has not ended. */
function mayRun(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function endLine({ pid, started, ended, cause, detail }: EndRecord): string | undefined {
  const who = `the connector before this one (process ${pid}, started ${new Date(started).toISOString()})`;
  if (cause !== undefined) return `${who} ended at ${new Date(ended!).toISOString()}: ${WORDS[cause]}${detail ? ` (${detail})` : ""}`;
  if (mayRun(pid)) return undefined;
  return `${who} ended without a record: it was killed from outside, as when memory runs out, or Node itself crashed`;
}

function detailOf(error: unknown): string | undefined {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  return [code, name].find((value): value is string => typeof value === "string" && DETAIL.test(value));
}

/**
 * Keep why this connector process ends, for the one that Claude Code starts after it. Claude Code records a stdio
 * server's stderr only while the server starts, so what a process writes there as it ends reaches nobody.
 *
 * The record lies beside the seat's launch material, in the private folder that the launcher removes with the agent. The
 * line about the process before goes to `say` first. The returned function takes the first cause and ignores later ones.
 * Call this only in a process that serves one seat: it also listens for an unexpected error and for the exit. A record that can't
 * be written changes nothing else.
 */
export function keepSeatEnd(material: string | undefined, say: (line: string) => void): (cause: SeatEnd, detail?: unknown) => void {
  if (!material) return () => {};
  const path = join(dirname(material), FILE);
  const before = readEnd(path);
  const line = before && endLine(before);
  if (line) say(line);
  const own: EndRecord = { pid: process.pid, started: Date.now() };
  const write = () => { try { writePrivateRecord(path, `${JSON.stringify(own)}\n`); } catch { /* the seat serves and ends without it */ } };
  write();
  const ended = (cause: SeatEnd, detail?: unknown) => {
    if (own.cause) return;
    Object.assign(own, { ended: Date.now(), cause, detail: typeof detail === "string" && DETAIL.test(detail) ? detail : detailOf(detail) });
    write();
  };
  process.on("uncaughtExceptionMonitor", (error) => ended("crashed", error));
  process.on("exit", (code) => ended("exit", String(code)));
  return ended;
}
