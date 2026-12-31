import { checkForUpdate } from "@cotal-ai/workspace";

/** Use the same npm selection as connector setup without loading the CLI command surface. */
export function checkInstalledRegistry(onLockWriteFailure?: (error: unknown) => void, signal?: AbortSignal) {
  return checkForUpdate(async args => {
    const entry = new URL("./lib/npm-invocation.js", import.meta.resolve("@cotal-ai/cli"));
    const { npmInvocation } = await import(entry.href) as typeof import("../implementations/cli/dist/lib/npm-invocation.js");
    return npmInvocation(process.env, args);
  }, onLockWriteFailure, signal);
}
