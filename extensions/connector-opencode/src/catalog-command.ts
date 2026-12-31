import { spawn } from "node:child_process";

/** Read a short-lived catalog command with closed stdin and a shared stdout/stderr byte limit. */
export function runCatalogCommand(
  bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, maxBuffer: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let failure: Error | undefined;
    const stop = (error: Error) => {
      failure ??= error;
      // Pipes may still be held open after the direct child exits. Close them without signalling
      // anything else, and wait for close, which also waits for Node to reap the direct child.
      if (child.pid !== undefined && !child.killed && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const command = [bin, ...args].join(" ");
    const timeout = new Error(`opencode ${args.join(" ")} did not finish within ${timeoutMs / 1000}s`);
    const timer = setTimeout(() => stop(timeout), timeoutMs);
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      chunks.push(chunk);
      bytes += chunk.length;
      if (bytes > maxBuffer) stop(new Error(`spawnSync ${bin} ENOBUFS`));
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.on("error", (error) => { failure ??= error; });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (!failure && code === 0) return resolve(Buffer.concat(stdout).toString("utf8"));
      if (failure === timeout) return reject(timeout);
      const err = Buffer.concat(stderr).toString("utf8");
      const error = failure ?? new Error(`Command failed: ${command}${err ? `\n${err}` : ""}`);
      reject(Object.assign(error, { stderr: err }));
    });
  });
}
