import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { daemonArgv } from "@cotal-ai/cli/self-exec";
import { executionIdentity } from "@cotal-ai/workspace";
import { retainedManagerRuntime } from "./manager-runtime-node.js";

/** The program that hosted Managers run: the copy that is kept for them, or this one where none is kept. */
export async function managerProgram(independent: boolean, retain: (source: string, logicalEntry?: string) => Promise<string>): Promise<string[]> {
  const [node, ...argv] = daemonArgv(), entry = argv.pop()!, identity = executionIdentity();
  const source = dirname(dirname(identity?.loadedEntry ?? entry));
  const kept = await retainedManagerRuntime(source, entry, identity?.logicalEntry, independent, existsSync(join(source, "desktop-runtime.json")), retain);
  return [kept?.node ?? node!, ...argv, kept?.entry ?? entry];
}

/** What a computer's first Manager waits for, done ahead: the connectors and the program. A start that comes meanwhile joins what runs. What
 *  fails here is left to that start, which does it again and says what went wrong. */
export function firstStart(wanted: () => boolean, connectors: () => Promise<void>, program: () => Promise<unknown>) {
  let running: Promise<void> | undefined;
  return {
    running: () => running,
    prepare(): void {
      if (running || !wanted()) return;
      running = connectors().then(async () => { if (wanted()) await program(); }).catch(() => {}).finally(() => { running = undefined; });
    },
  };
}
