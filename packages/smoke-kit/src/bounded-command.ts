import { spawn } from "node:child_process";

export interface BoundedCommandResult {
  exit: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** The bound on time ran out and the child was killed. */
  timeout: boolean;
  /** The bound on output ran out and the child was killed. */
  truncated: boolean;
  /** The child could not be started: the error's name and code, never its message. */
  error?: { name: string; code?: string };
}

/**
 * Run one command with a bound on its time and on its output, and return how it ended.
 *
 * The child is not detached and the only process ever signalled is that child, by the handle this
 * call holds. A process group is never signalled, so a grandchild that outlives a killed child is the
 * caller's to find by a recorded identity.
 */
export function runBounded(
  file: string,
  argv: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBytes?: number } = {},
): Promise<BoundedCommandResult> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const maxBytes = opts.maxBytes ?? 4 * 1024 * 1024;
  return new Promise((resolve) => {
    let stdout = "", stderr = "", timeout = false, truncated = false, settled = false;
    const child = spawn(file, [...argv], { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => { timeout = true; child.kill("SIGKILL"); }, timeoutMs);
    const finish = (result: Partial<BoundedCommandResult>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exit: null, signal: null, stdout, stderr, timeout, truncated, ...result });
    };
    const collect = (stream: "stdout" | "stderr", bytes: Buffer): void => {
      const remaining = maxBytes - Buffer.byteLength(stdout) - Buffer.byteLength(stderr);
      const text = bytes.subarray(0, Math.max(0, remaining)).toString();
      if (stream === "stdout") stdout += text; else stderr += text;
      if (bytes.length > remaining) { truncated = true; child.kill("SIGKILL"); }
    };
    child.stdout.on("data", (bytes: Buffer) => collect("stdout", bytes));
    child.stderr.on("data", (bytes: Buffer) => collect("stderr", bytes));
    child.once("error", (error: NodeJS.ErrnoException) => finish({ error: { name: error.name, ...(error.code ? { code: error.code } : {}) } }));
    child.once("close", (exit, signal) => finish({ exit, signal }));
  });
}
