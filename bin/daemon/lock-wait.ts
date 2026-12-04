/**
 * A native macOS `daemon serve` that finds another live daemon holding this daemon home's lifetime
 * lock waits for that holder to exit, rather than exiting at once. The LaunchAgent's `KeepAlive`
 * would otherwise start it again every ten seconds for as long as the holder runs, and every one of
 * those starts would be refused and reported.
 *
 * The wait never touches the lock, so the holder, its Manager and agents, and any update handoff
 * see nothing of it. It watches only the holder's process. When that process is gone, `serve` exits
 * with its original refusal and launchd starts a fresh one, which runs every startup step again and
 * takes the lock. A record that does not name the holder's start token cannot tell a live holder
 * from a reused pid, so that case refuses at once, as before.
 */
import { setTimeout as delay } from "node:timers/promises";
import { queryDaemon } from "./client.js";
import type { DaemonPaths } from "./endpoint.js";
import { processBirth, readLifetimeRecord } from "./lifetime.js";

/** Wait while the live process that holds `paths.lock` runs. Returns at once when it cannot be named. */
export async function waitForLockHolder(paths: DaemonPaths, log: (line: string) => void, pollMs = 2000): Promise<void> {
  const holder = readLifetimeRecord(paths.lock);
  if (!holder?.start || processBirth(holder.pid) !== holder.start) return;
  const version = await holderVersion(paths);
  log(`daemon: another daemon (pid ${holder.pid}${version ? `, cotal ${version}` : ""}, started ${holder.startedAt}) serves this daemon home; this service waits until that process exits, then starts again`);
  while (processBirth(holder.pid) === holder.start) await delay(pollMs);
  log(`daemon: pid ${holder.pid} exited; this service exits so launchd starts it again`);
}

/** The holder's own version, from its status reply. Naming it is best effort; the pid and start time name it otherwise. */
async function holderVersion(paths: DaemonPaths): Promise<string | undefined> {
  try {
    const reply = await queryDaemon({ paths, timeoutMs: 5000 });
    return reply.ok && typeof reply.result.version === "string" ? reply.result.version : undefined;
  } catch { return undefined; }
}
