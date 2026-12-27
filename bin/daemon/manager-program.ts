import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { daemonArgv } from "@cotal-ai/cli/self-exec";
import { executionIdentity } from "@cotal-ai/workspace";
import { retainedManagerRuntime } from "./manager-runtime-node.js";
import type { HostedManager } from "./protocol.js";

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

/** Say in `host.view` what its start waits for, as soon as that takes more than a moment. Mostly it doesn't, and then nothing is said. From
 *  then on the space is on its way, however it stood before. */
export async function named<T>(host: { view: HostedManager; stopping: boolean }, kind: "connectors" | "program", work: Promise<T>, changed: () => void): Promise<T> {
  const startedAt = new Date().toISOString();
  const timer = setTimeout(() => {
    if (host.stopping) return;
    host.view = { ...host.view, state: "starting", connection: undefined, reason: undefined, lastRefusal: undefined, next: undefined, observedAt: undefined, startupPhase: { kind, startedAt } };
    changed();
  }, 1_000);
  try { return await work; }
  finally {
    clearTimeout(timer);
    if (host.view.startupPhase?.kind === kind) { host.view = { ...host.view, startupPhase: undefined }; changed(); }
  }
}
