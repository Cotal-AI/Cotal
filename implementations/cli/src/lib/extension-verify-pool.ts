import { spawn, type ChildProcess } from "node:child_process";
import { availableParallelism } from "node:os";

/** The line a verifier child prints to hand its entry back as data. Third-party code the child imports can print anything, so the parent takes exactly one. */
export const STAGE_ENTRY_MARKER = "cotal:stage-entry ";

export interface VerifyChildResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
  /** The pool stopped this child because a lower-numbered one failed. Its status says nothing about the package. */
  readonly stopped?: boolean;
}

export interface VerifyJob { readonly argv: readonly string[] }

/** What a set of children produced, in request order. `failed` is the lowest-numbered child that failed on its own. */
export interface VerifyOutcome {
  readonly results: readonly (VerifyChildResult | undefined)[];
  readonly failed?: number;
  readonly interrupted: boolean;
}

export const verifyPoolSize = (jobs: number): number => Math.max(1, Math.min(4, availableParallelism(), jobs));

/**
 * Run the children with at most `size` alive. When child `f` fails, no further child starts and every running child after `f` is
 * stopped. Children before `f` run on, since one of them failing would be the failure a serial run reports. Output is captured
 * whole, so the caller prints it in request order whatever order the children finished in.
 */
export async function runVerifyPool(file: string, jobs: readonly VerifyJob[], options: {
  readonly env: NodeJS.ProcessEnv;
  readonly size?: number;
  readonly interrupted?: () => boolean;
}): Promise<VerifyOutcome> {
  const results: (VerifyChildResult | undefined)[] = new Array(jobs.length).fill(undefined);
  const running = new Map<number, ChildProcess>();
  const stopped = new Set<number>();
  let next = 0, halted = false, interrupted = false;
  const stopAfter = (limit: number): void => {
    halted = true;
    for (const [index, child] of running) if (index > limit && !stopped.has(index)) { stopped.add(index); child.kill("SIGTERM"); }
  };
  const one = (index: number): Promise<void> => new Promise(resolve => {
    const child = spawn(file, [...jobs[index]!.argv], { env: options.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    running.set(index, child);
    let stdout = "", stderr = "", error: string | undefined;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", cause => { error = cause.message; });
    child.once("close", status => {
      running.delete(index);
      const own = error ? null : status;
      results[index] = { status: own, stdout, stderr, ...(error ? { error } : {}), ...(stopped.has(index) ? { stopped: true } : {}) };
      if (own !== 0 && !stopped.has(index)) stopAfter(index);
      resolve();
    });
  });
  const lane = async (): Promise<void> => {
    while (!halted) {
      if (options.interrupted?.()) { interrupted = true; stopAfter(-1); return; }
      const index = next++;
      if (index >= jobs.length) return;
      await one(index);
    }
  };
  const watch = setInterval(() => { if (options.interrupted?.()) { interrupted = true; stopAfter(-1); } }, 50);
  try { await Promise.all(Array.from({ length: options.size ?? verifyPoolSize(jobs.length) }, lane)); }
  finally { clearInterval(watch); }
  const failed = results.findIndex(result => result !== undefined && !result.stopped && result.status !== 0);
  return { results, interrupted, ...(failed === -1 ? {} : { failed }) };
}

/** The one entry line a child printed. Zero lines or more than one is refused, not guessed. */
export function takeStageEntry(stdout: string, pkg: string): { readonly entry: unknown; readonly rest: string } {
  const lines = stdout.split("\n");
  const marked = lines.filter(line => line.startsWith(STAGE_ENTRY_MARKER));
  if (marked.length !== 1) throw new Error(`the verifier for ${pkg} returned ${marked.length === 0 ? "no entry" : `${marked.length} entries`}; exactly one is required`);
  let entry: unknown;
  try { entry = JSON.parse(marked[0]!.slice(STAGE_ENTRY_MARKER.length)); }
  catch { throw new Error(`the verifier for ${pkg} returned an entry that is not valid JSON`); }
  return { entry, rest: lines.filter(line => !line.startsWith(STAGE_ENTRY_MARKER)).join("\n") };
}
