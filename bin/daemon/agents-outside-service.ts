import { readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { bootToken, identityVerdict, readRecord, recordPath } from "@cotal-ai/seat";

/** The systemd unit that a process belongs to: the last part of its control group. */
const unitOf = (pid: number): string | undefined => /^0::\/(?:[^\r\n]*\/)?([^/\r\n]+)\n?$/.exec(readFileSync(`/proc/${pid}/cgroup`, "utf8"))?.[1];

/**
 * The lifecycles of the agents that go on while the background service restarts, for display only. On Linux a Manager that the service runs
 * starts a terminal agent under a custodian in a systemd scope of its own (`implementations/manager/src/runtime/hosted-pty.ts`), and the next
 * Manager takes it back. An agent counts only while its custodian and its own process are the recorded ones and the custodian is in that scope.
 * A record that can't be read or proves less is left out, so the question before a restart goes on to warn about that agent.
 */
export function agentsOutsideService(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  const outside = new Set<string>();
  // A Manager of the service never receives COTAL_SEAT_ROOT, so its custody records are always below HOME.
  if (process.platform !== "linux" || env.COTAL_SEAT_ROOT || !env.HOME || !isAbsolute(env.HOME)) return outside;
  const root = join(env.HOME, ".cotal", "seats"), boot = bootToken();
  let ids: string[];
  try { ids = readdirSync(root); } catch { return outside; }
  for (const id of ids) {
    try {
      const { bootId, lifecycleUid, custodianPid, custodianStart, childPid, childStart } = readRecord(recordPath(root, id));
      if (!boot || bootId !== boot || !lifecycleUid || !custodianStart || !childStart) continue;
      if (unitOf(custodianPid) === `cotal-seat-${lifecycleUid}-${id}.scope` && identityVerdict(custodianPid, custodianStart) === "live"
        && identityVerdict(childPid, childStart) === "live") outside.add(lifecycleUid);
    } catch { /* Nothing is known of this one. */ }
  }
  return outside;
}
