import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import { CommandFailure } from "@cotal-ai/workspace/local-observation";
import type { NativeResult } from "./install.js";

/** A macOS or Linux stop with a step that was not confirmed. Its words never hold what the native tool printed, and never say a
 *  request had no effect: it may have landed before the tool failed or ran out of time. */
export function stopIncomplete(code: "STOP_DISABLE_FAILED" | "STOP_DISABLE_UNCONFIRMED" | "STOP_END_UNCONFIRMED", autostart: "on" | "off" | "unknown", unit: string, cause?: unknown): CommandFailure {
  const message = code === "STOP_DISABLE_FAILED" ? "could not confirm that automatic start was turned off, so the service was not stopped"
    : code === "STOP_END_UNCONFIRMED" ? `automatic start is already off for ${unit}, but could not confirm that the service stopped. Start it again with \`cotal daemon start\` to turn automatic start back on.`
    : autostart === "on" ? `automatic start is still on for ${unit}, so the service was not stopped`
    : `could not confirm that automatic start is off for ${unit}, so the service was not stopped`;
  return new CommandFailure("unknown", "OPERATION_UNKNOWN", message, { cause, native: { code, detail: { autostart } }, ...(code === "STOP_DISABLE_FAILED" ? { remedy: "run `cotal daemon stop` again" } : {}) });
}

/** A service with no record is removed only while it is still what was read before. */
export function leftoverChanged(): CommandFailure {
  return new CommandFailure("refused", "CONFLICT", "the background service on this computer changed in the meantime; nothing was removed", { remedy: "run the same command again" });
}

/** What goes wrong once a service with no record is being removed is not a refusal: its job may be gone already. */
export function removing<T>(unit: string, unitPath: string, work: () => T): T {
  try { return work(); }
  catch (error) {
    if (error instanceof CommandFailure && error.outcome === "unknown") throw error;
    throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `removing the old background service ${unit} was not confirmed; ${unitPath} may still be there`, { cause: error, remedy: "run the same command again" });
  }
}

/** Runs one native tool by absolute path with the existing bounds, never through a shell. */
export function nativeRun(file: string, args: readonly string[], env?: NodeJS.ProcessEnv, timeoutMs = 30_000): NativeResult {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("native operation deadline expired");
  const started = Date.now();
  const result = spawnSync(file, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 256 * 1024, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...(env ? { env } : {}) });
  if (result.error || result.signal) {
    const elapsedMs = Date.now() - started;
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
    const reason = code === "ETIMEDOUT" ? `timed out after ${timeoutMs / 1000} s`
      : code === "ENOBUFS" ? "exceeded its 256 KiB output limit"
      : code ? `could not start or complete (${code})`
      : `exited by signal ${result.signal}`;
    throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `${basename(file)} ${reason} (elapsed ${elapsedMs} ms); no further native step was taken`, {
      native: { code: code ?? result.signal ?? "NATIVE_TOOL_FAILED", detail: { elapsedMs, timeoutMs, signal: result.signal } },
    });
  }
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  return { status: result.status, stdout, detail: (stderr.trim() || stdout.trim()).replace(/[\u0000-\u001f\u007f]+/gu, " ").slice(0, 300) };
}
